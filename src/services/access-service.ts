import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import type { AppEnv } from "../app-types";
import { DomainError } from "../domain/errors";

// Cloudflare Access injects this header on requests to the protected application paths.
export const ACCESS_JWT_HEADER = "Cf-Access-Jwt-Assertion";
// Access also keeps the same application token in this cookie for the whole hostname, which is
// the only proof available on routes outside the Access application paths (e.g. /api/files).
export const ACCESS_JWT_COOKIE = "CF_Authorization";

const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);
const TEAM_HOST_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/u;
const AUDIENCE_PATTERN = /^[0-9a-f]{64}$/u;
const JWT_PATTERN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u;
const MAX_JWT_LENGTH = 8192;
const MAX_KEY_ID_LENGTH = 256;
const CLOCK_SKEW_SECONDS = 60;
const KEY_CACHE_TTL_MS = 60 * 60 * 1000;
// An unknown key ID only triggers a refresh after this cooldown, so random `kid` values cannot
// turn admin requests into a stream of certificate fetches.
const KEY_REFRESH_COOLDOWN_MS = 5 * 60 * 1000;
const FAILED_FETCH_RETRY_MS = 30 * 1000;
const CERTS_FETCH_TIMEOUT_MS = 5000;

const textEncoder = new TextEncoder();

export interface AccessBindings {
  readonly UPLOAD_ORIGIN: string;
  readonly ACCESS_TEAM_DOMAIN?: string;
  readonly ACCESS_AUD?: string;
}

export interface EnforcedAccessPolicy {
  readonly mode: "enforced";
  readonly issuer: string;
  readonly audience: string;
}

export type AccessPolicy = { readonly mode: "disabled" } | EnforcedAccessPolicy;

export type AccessRejectReason = "missing" | "malformed" | "claims" | "unknown_key" | "signature";

export type AccessVerification =
  { readonly valid: true } | { readonly valid: false; readonly reason: AccessRejectReason };

interface KeyCacheEntry {
  readonly keys: ReadonlyMap<string, CryptoKey>;
  readonly fetchedAt: number;
  readonly attemptedAt: number;
  readonly lastAttemptFailed: boolean;
}

const keyCache = new Map<string, KeyCacheEntry>();

function isLocalOrigin(origin: string): boolean {
  try {
    return LOCAL_HOSTNAMES.has(new URL(origin).hostname);
  } catch {
    return false;
  }
}

function normalizeTeamDomain(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value.includes("://") ? value : `https://${value}`);
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== "" ||
    !TEAM_HOST_PATTERN.test(url.hostname)
  ) {
    return null;
  }
  return url.origin;
}

/**
 * Access is mandatory outside local development. Only a localhost UPLOAD_ORIGIN with both values
 * unset disables it; any other missing or malformed value fails closed.
 */
export function resolveAccessPolicy(env: AccessBindings): AccessPolicy {
  const teamDomain = env.ACCESS_TEAM_DOMAIN?.trim() ?? "";
  const audience = env.ACCESS_AUD?.trim().toLowerCase() ?? "";
  if (teamDomain === "" && audience === "" && isLocalOrigin(env.UPLOAD_ORIGIN)) {
    return { mode: "disabled" };
  }

  const issuer = normalizeTeamDomain(teamDomain);
  if (issuer === null || !AUDIENCE_PATTERN.test(audience)) {
    throw new DomainError("INTERNAL_ERROR", 500, "Cloudflare Access 設定無效。");
  }
  return { mode: "enforced", issuer, audience };
}

function decodeBase64Url(segment: string): Uint8Array<ArrayBuffer> | null {
  try {
    const base64 = segment.replaceAll("-", "+").replaceAll("_", "/");
    const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="));
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
}

function decodeJsonSegment(segment: string): Record<string, unknown> | null {
  const bytes = decodeBase64Url(segment);
  if (bytes === null) {
    return null;
  }
  try {
    const value: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes),
    );
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function isOptionalPastTime(value: unknown, nowSeconds: number): boolean {
  return (
    value === undefined ||
    (typeof value === "number" &&
      Number.isFinite(value) &&
      value <= nowSeconds + CLOCK_SKEW_SECONDS)
  );
}

function hasValidClaims(
  payload: Record<string, unknown>,
  policy: EnforcedAccessPolicy,
  nowSeconds: number,
): boolean {
  const audiences =
    typeof payload.aud === "string" ? [payload.aud] : Array.isArray(payload.aud) ? payload.aud : [];
  return (
    payload.iss === policy.issuer &&
    audiences.includes(policy.audience) &&
    typeof payload.exp === "number" &&
    Number.isFinite(payload.exp) &&
    payload.exp > nowSeconds &&
    isOptionalPastTime(payload.nbf, nowSeconds) &&
    isOptionalPastTime(payload.iat, nowSeconds)
  );
}

async function importSigningKeys(payload: unknown): Promise<Map<string, CryptoKey> | null> {
  if (typeof payload !== "object" || payload === null) {
    return null;
  }
  const candidates = (payload as { readonly keys?: unknown }).keys;
  if (!Array.isArray(candidates)) {
    return null;
  }

  const keys = new Map<string, CryptoKey>();
  for (const candidate of candidates as unknown[]) {
    if (typeof candidate !== "object" || candidate === null) {
      continue;
    }
    const jwk = candidate as Record<string, unknown>;
    if (
      jwk.kty !== "RSA" ||
      typeof jwk.kid !== "string" ||
      jwk.kid.length === 0 ||
      jwk.kid.length > MAX_KEY_ID_LENGTH ||
      typeof jwk.n !== "string" ||
      typeof jwk.e !== "string" ||
      (jwk.alg !== undefined && jwk.alg !== "RS256") ||
      (jwk.use !== undefined && jwk.use !== "sig")
    ) {
      continue;
    }
    try {
      keys.set(
        jwk.kid,
        await crypto.subtle.importKey(
          "jwk",
          { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
          { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
          false,
          ["verify"],
        ),
      );
    } catch {
      // Skip a key that WebCrypto cannot use; the remaining keys may still verify the token.
    }
  }
  return keys.size === 0 ? null : keys;
}

async function fetchSigningKeys(issuer: string): Promise<Map<string, CryptoKey> | null> {
  try {
    const response = await fetch(`${issuer}/cdn-cgi/access/certs`, {
      signal: AbortSignal.timeout(CERTS_FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      return null;
    }
    return await importSigningKeys(await response.json<unknown>());
  } catch {
    return null;
  }
}

async function findSigningKey(issuer: string, keyId: string): Promise<CryptoKey | null> {
  const now = Date.now();
  const entry = keyCache.get(issuer);
  if (entry !== undefined && now - entry.fetchedAt < KEY_CACHE_TTL_MS) {
    const cachedKey = entry.keys.get(keyId);
    if (cachedKey !== undefined) {
      return cachedKey;
    }
  }

  if (entry !== undefined) {
    const cooldown = entry.lastAttemptFailed ? FAILED_FETCH_RETRY_MS : KEY_REFRESH_COOLDOWN_MS;
    if (now - entry.attemptedAt < cooldown) {
      return null;
    }
  }

  const keys = await fetchSigningKeys(issuer);
  if (keys === null) {
    keyCache.set(issuer, {
      keys: entry?.keys ?? new Map<string, CryptoKey>(),
      fetchedAt: entry?.fetchedAt ?? 0,
      attemptedAt: now,
      lastAttemptFailed: true,
    });
    return null;
  }

  keyCache.set(issuer, { keys, fetchedAt: now, attemptedAt: now, lastAttemptFailed: false });
  return keys.get(keyId) ?? null;
}

export async function verifyAccessJwt(
  token: string,
  policy: EnforcedAccessPolicy,
  nowSeconds: number,
): Promise<AccessVerification> {
  if (token.length > MAX_JWT_LENGTH || !JWT_PATTERN.test(token)) {
    return { valid: false, reason: "malformed" };
  }
  const [encodedHeader = "", encodedPayload = "", encodedSignature = ""] = token.split(".");
  const header = decodeJsonSegment(encodedHeader);
  const payload = decodeJsonSegment(encodedPayload);
  const signature = decodeBase64Url(encodedSignature);
  if (
    header === null ||
    payload === null ||
    signature === null ||
    header.alg !== "RS256" ||
    typeof header.kid !== "string" ||
    header.kid.length === 0 ||
    header.kid.length > MAX_KEY_ID_LENGTH
  ) {
    return { valid: false, reason: "malformed" };
  }

  // Check the cheap claims first so foreign or expired tokens never trigger a key fetch.
  if (!hasValidClaims(payload, policy, nowSeconds)) {
    return { valid: false, reason: "claims" };
  }

  const key = await findSigningKey(policy.issuer, header.kid);
  if (key === null) {
    return { valid: false, reason: "unknown_key" };
  }

  const verified = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    signature,
    textEncoder.encode(`${encodedHeader}.${encodedPayload}`),
  );
  return verified ? { valid: true } : { valid: false, reason: "signature" };
}

function readAccessJwt(context: Context<AppEnv>): string | null {
  const header = context.req.header(ACCESS_JWT_HEADER);
  if (header !== undefined) {
    return header.trim();
  }
  return getCookie(context, ACCESS_JWT_COOKIE) ?? null;
}

/**
 * Proves the browser passed Cloudflare Access. This is an extra layer in front of the admin token
 * and admin session; it never grants admin capability by itself.
 */
export async function hasValidAccessIdentity(context: Context<AppEnv>): Promise<boolean> {
  const policy = resolveAccessPolicy(context.env);
  if (policy.mode === "disabled") {
    return true;
  }

  const token = readAccessJwt(context);
  const result: AccessVerification =
    token === null || token.length === 0
      ? { valid: false, reason: "missing" }
      : await verifyAccessJwt(token, policy, Math.floor(Date.now() / 1000));
  if (!result.valid) {
    console.warn(
      JSON.stringify({
        level: "warn",
        event: "admin_access.rejected",
        reason: result.reason,
        requestId: context.get("requestId"),
      }),
    );
  }
  return result.valid;
}
