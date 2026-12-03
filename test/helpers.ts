import { env, exports } from "cloudflare:workers";
import { vi } from "vitest";
import { TEST_PRIVATE_JWK, WRONG_PRIVATE_JWK } from "./access-keys";
import { createInvitation } from "../src/repositories/invitation-repository";
import { createAdminSession } from "../src/repositories/admin-session-repository";
import { createInvitationTokenHash } from "../src/services/invitation-service";
import { hashPepperedValue } from "../src/utils/hash";
import type { UploadRateLimits } from "../src/domain/quota";
import { TEMP_OBJECT_PREFIX } from "../src/domain/storage";

export const TEST_INVITATION_ID = "test-invitation";
export const TEST_ADMIN_TOKEN = "test-admin-token-32-bytes-minimum-0123456789";
export const TEST_UPLOAD_ORIGIN = "https://upload.example.test";
export const ADMIN_SESSION_COOKIE = "__Host-jwander_admin_session";
export const INVITATION_SESSION_COOKIE = "__Host-jwander_upload_session";
export const TEST_ACCESS_ISSUER = "https://test-team.cloudflareaccess.com";
export const TEST_ACCESS_AUD = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
export const TEST_ACCESS_KID = "test-access-key-1";
export const ACCESS_CERTS_URL = `${TEST_ACCESS_ISSUER}/cdn-cgi/access/certs`;
let invitationExchangeSequence = 0;
export const TEST_UPLOAD_RATE_LIMITS: UploadRateLimits = {
  reservationWindowSeconds: 600,
  reservationLimit: 10,
  hourlyWindowSeconds: 3600,
  hourlyBytes: 100 * 1024 * 1024,
  dailyWindowSeconds: 86_400,
  dailyBytes: 300 * 1024 * 1024,
};

export async function resetState(maxBytes = 3221225472): Promise<void> {
  const listed = await env.FILES.list({ prefix: TEMP_OBJECT_PREFIX, limit: 1000 });
  if (listed.objects.length > 0) {
    await env.FILES.delete(listed.objects.map((object) => object.key));
  }

  await env.DB.batch([
    env.DB.prepare("DELETE FROM admin_sessions"),
    env.DB.prepare("DELETE FROM upload_sessions"),
    env.DB.prepare("DELETE FROM upload_invitation_tokens"),
    env.DB.prepare("DELETE FROM upload_reservations"),
    env.DB.prepare("DELETE FROM rate_limit_events"),
    env.DB.prepare("DELETE FROM cleanup_runs"),
    env.DB.prepare("DELETE FROM reconciliation_state"),
    env.DB.prepare("DELETE FROM files"),
    env.DB.prepare("DELETE FROM upload_invitations"),
    env.DB.prepare("DELETE FROM private_partitions"),
    env.DB.prepare(
      `UPDATE storage_usage
         SET used_bytes = 0,
             reserved_bytes = 0,
             max_bytes = ?1,
             updated_at = unixepoch()
         WHERE id = 1`,
    ).bind(maxBytes),
  ]);
}

const realFetch = globalThis.fetch;

type FetchInput = Parameters<typeof fetch>[0];
type FetchImpl = (input: FetchInput, init?: RequestInit) => Promise<Response>;

function publicJwk(privateJwk: JsonWebKey): JsonWebKey {
  return { kty: "RSA", n: privateJwk.n ?? "", e: privateJwk.e ?? "", alg: "RS256", use: "sig" };
}

function requestUrl(input: FetchInput): string {
  if (typeof input === "string") {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
}

/** Serves the test Access JWKS for the certs URL and delegates everything else to `fallback`. */
export function routeFetch(fallback: FetchImpl): FetchImpl {
  return (input, init) => {
    if (requestUrl(input) === ACCESS_CERTS_URL) {
      return Promise.resolve(
        Response.json({ keys: [{ ...publicJwk(TEST_PRIVATE_JWK), kid: TEST_ACCESS_KID }] }),
      );
    }
    return fallback(input, init);
  };
}

/** Installs the default outbound fetch router (certs only; other URLs reach the real fetch). */
export function installDefaultFetchRouter(): void {
  vi.spyOn(globalThis, "fetch").mockImplementation(routeFetch(realFetch));
}

export function mockSuccessfulTurnstile(action: "invite" | "admin" = "invite"): void {
  vi.spyOn(globalThis, "fetch").mockImplementation(
    routeFetch(() =>
      Promise.resolve(Response.json({ success: true, hostname: "upload.example.test", action })),
    ),
  );
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function encodeJson(value: unknown): string {
  return base64Url(new TextEncoder().encode(JSON.stringify(value)));
}

export interface SignAccessJwtOptions {
  readonly header?: Record<string, unknown>;
  readonly claims?: Record<string, unknown>;
  /** Sign with the second fixed key while keeping the known kid. */
  readonly wrongKey?: boolean;
}

/** Signs a Cloudflare Access style JWT with the fixed test key. */
export async function signAccessJwt(options?: SignAccessJwtOptions): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", kid: TEST_ACCESS_KID, typ: "JWT", ...options?.header };
  const claims = {
    iss: TEST_ACCESS_ISSUER,
    aud: [TEST_ACCESS_AUD],
    sub: "test-subject",
    email: "admin@example.test",
    iat: now,
    nbf: now,
    exp: now + 3600,
    ...options?.claims,
  };
  const signingInput = `${encodeJson(header)}.${encodeJson(claims)}`;
  const key = await crypto.subtle.importKey(
    "jwk",
    options?.wrongKey === true ? WRONG_PRIVATE_JWK : TEST_PRIVATE_JWK,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${base64Url(new Uint8Array(signature))}`;
}

export async function createTestInvitation(options?: {
  readonly id?: string;
  readonly now?: number;
  readonly maxFiles?: number;
  readonly maxBytes?: number;
  readonly expiresAt?: number;
  readonly canUpload?: boolean;
}): Promise<string> {
  const id = options?.id ?? TEST_INVITATION_ID;
  const now = options?.now ?? Math.floor(Date.now() / 1000);
  await createInvitation(env.DB, {
    id,
    tokenHash: await hashPepperedValue("test-invitation-token", id),
    label: "測試邀請",
    maxFiles: options?.maxFiles ?? 100,
    unlimitedFiles: false,
    maxBytes: options?.maxBytes ?? 3221225472,
    canUpload: options?.canUpload ?? true,
    createdAt: now - 1,
    expiresAt: options?.expiresAt ?? now + 2_592_000,
  });
  return id;
}

export async function createTestInvitationSession(): Promise<string> {
  const token = "A".repeat(43);
  const now = Math.floor(Date.now() / 1000);
  await createInvitation(env.DB, {
    id: TEST_INVITATION_ID,
    tokenHash: await createInvitationTokenHash(env.DELETE_TOKEN_PEPPER, token),
    label: "測試邀請",
    maxFiles: 100,
    unlimitedFiles: false,
    maxBytes: 3221225472,
    canUpload: true,
    createdAt: now - 1,
    expiresAt: now + 2_592_000,
  });
  const exchange = await exports.default.fetch(
    new Request("https://upload.example.test/api/invitations/exchange", {
      method: "POST",
      headers: {
        "CF-Connecting-IP": `203.0.113.${++invitationExchangeSequence}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ token, turnstileToken: "test-invitation-challenge" }),
    }),
  );
  if (exchange.status !== 200) {
    throw new Error(`Unable to create test invitation session: ${exchange.status}`);
  }
  const setCookie = exchange.headers.get("Set-Cookie");
  if (setCookie === null) {
    throw new Error("Invitation exchange did not set a session cookie.");
  }
  return setCookie.split(";", 1)[0] ?? setCookie;
}

export async function createTestAdminSession(options?: {
  readonly token?: string;
  readonly createdAt?: number;
  readonly expiresAt?: number;
  readonly revoked?: boolean;
  /** Omit the CF_Authorization cookie to simulate a request that did not pass Access. */
  readonly withoutAccess?: boolean;
}): Promise<string> {
  const token = options?.token ?? "A".repeat(43);
  const now = Math.floor(Date.now() / 1000);
  await createAdminSession(env.DB, {
    id: crypto.randomUUID(),
    tokenHash: await hashPepperedValue(env.DELETE_TOKEN_PEPPER, `admin-session\u0000${token}`),
    createdAt: options?.createdAt ?? now - 1,
    expiresAt: options?.expiresAt ?? now + 14_400,
  });
  if (options?.revoked === true) {
    await env.DB.prepare("UPDATE admin_sessions SET revoked_at = ?1 WHERE token_hash = ?2")
      .bind(now, await hashPepperedValue(env.DELETE_TOKEN_PEPPER, `admin-session\u0000${token}`))
      .run();
  }
  const sessionCookie = `${ADMIN_SESSION_COOKIE}=${token}`;
  return options?.withoutAccess === true
    ? sessionCookie
    : `${sessionCookie}; CF_Authorization=${await signAccessJwt()}`;
}

export interface CompletedUpload {
  readonly id: string;
  readonly filename: string;
  readonly sizeBytes: number;
  readonly detectedMime: string;
  readonly previewPolicy: "inline" | "download_only";
  readonly previewUrl: string | null;
  readonly downloadUrl: string;
  readonly deleteToken: string;
  readonly deleteUrl: string;
}
