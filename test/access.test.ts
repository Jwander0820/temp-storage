import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInvitation } from "../src/repositories/invitation-repository";
import { resolveAccessPolicy } from "../src/services/access-service";
import { createInvitationTokenHash } from "../src/services/invitation-service";
import type { CompletedUpload } from "./helpers";
import {
  ADMIN_SESSION_COOKIE,
  INVITATION_SESSION_COOKIE,
  TEST_ACCESS_AUD,
  TEST_ACCESS_ISSUER,
  TEST_ACCESS_KID,
  TEST_ADMIN_TOKEN,
  TEST_UPLOAD_ORIGIN,
  createTestAdminSession,
  createTestInvitationSession,
  mockSuccessfulTurnstile,
  resetState,
  signAccessJwt,
} from "./helpers";

const ORIGIN = "https://upload.example.test";
const SIBLING_AUD = "f".repeat(64);
let ipSequence = 0;

function get(path: string, headers: Record<string, string>): Promise<Response> {
  return exports.default.fetch(new Request(`${ORIGIN}${path}`, { headers }));
}

function login(headers: Record<string, string> = {}): Promise<Response> {
  return exports.default.fetch(
    new Request(`${ORIGIN}/api/admin/session`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
        "CF-Connecting-IP": `198.51.100.${100 + ++ipSequence}`,
        "Content-Type": "application/json",
        ...headers,
      },
      body: JSON.stringify({ turnstileToken: "test-admin-challenge" }),
    }),
  );
}

function expectSessionCookieAttributes(setCookie: string, name: string): void {
  expect(setCookie.startsWith(`${name}=`)).toBe(true);
  expect(setCookie).toContain("Path=/");
  expect(setCookie).not.toMatch(/Path=\/[^;\s]/u);
  expect(setCookie).toContain("Secure");
  expect(setCookie).toContain("HttpOnly");
  expect(setCookie).toContain("SameSite=Strict");
  expect(setCookie).not.toMatch(/Domain=/iu);
}

describe("resolveAccessPolicy", () => {
  const LOCAL = "http://localhost:8976";
  const HOST = "test-team.cloudflareaccess.com";

  it("disables Access only for a local origin with both values empty", () => {
    expect(resolveAccessPolicy({ UPLOAD_ORIGIN: LOCAL })).toEqual({ mode: "disabled" });
    expect(
      resolveAccessPolicy({ UPLOAD_ORIGIN: LOCAL, ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "" }),
    ).toEqual({ mode: "disabled" });
    expect(resolveAccessPolicy({ UPLOAD_ORIGIN: "http://127.0.0.1:8976" })).toEqual({
      mode: "disabled",
    });
  });

  it("fails closed for a non-local origin without Access settings", () => {
    expect(() => resolveAccessPolicy({ UPLOAD_ORIGIN: ORIGIN })).toThrow("Cloudflare Access");
    expect(() =>
      resolveAccessPolicy({ UPLOAD_ORIGIN: ORIGIN, ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "" }),
    ).toThrow("Cloudflare Access");
  });

  it("fails closed when a local origin sets only one value", () => {
    expect(() =>
      resolveAccessPolicy({ UPLOAD_ORIGIN: LOCAL, ACCESS_AUD: TEST_ACCESS_AUD }),
    ).toThrow("Cloudflare Access");
    expect(() =>
      resolveAccessPolicy({ UPLOAD_ORIGIN: LOCAL, ACCESS_TEAM_DOMAIN: TEST_ACCESS_ISSUER }),
    ).toThrow("Cloudflare Access");
  });

  it("normalizes a bare host and an uppercase audience", () => {
    expect(
      resolveAccessPolicy({
        UPLOAD_ORIGIN: ORIGIN,
        ACCESS_TEAM_DOMAIN: ` ${HOST} `,
        ACCESS_AUD: ` ${TEST_ACCESS_AUD.toUpperCase()} `,
      }),
    ).toEqual({ mode: "enforced", issuer: TEST_ACCESS_ISSUER, audience: TEST_ACCESS_AUD });
    expect(
      resolveAccessPolicy({
        UPLOAD_ORIGIN: ORIGIN,
        ACCESS_TEAM_DOMAIN: TEST_ACCESS_ISSUER,
        ACCESS_AUD: TEST_ACCESS_AUD,
      }),
    ).toEqual({ mode: "enforced", issuer: TEST_ACCESS_ISSUER, audience: TEST_ACCESS_AUD });
  });

  it.each([
    "http://test-team.cloudflareaccess.com",
    "https://evil.example.com",
    "https://cloudflareaccess.com.evil.com",
    "https://test-team.cloudflareaccess.com.evil.com",
    "https://test-team.cloudflareaccess.com/extra",
    "https://test-team.cloudflareaccess.com:8443",
    "https://test-team.cloudflareaccess.com/?a=b",
    "https://user@test-team.cloudflareaccess.com",
  ])("rejects the team domain %s", (teamDomain) => {
    expect(() =>
      resolveAccessPolicy({
        UPLOAD_ORIGIN: ORIGIN,
        ACCESS_TEAM_DOMAIN: teamDomain,
        ACCESS_AUD: TEST_ACCESS_AUD,
      }),
    ).toThrow("Cloudflare Access");
  });

  it.each(["abc123", "g".repeat(64), TEST_ACCESS_AUD.slice(1), `${TEST_ACCESS_AUD}0`])(
    "rejects the audience %s",
    (audience) => {
      expect(() =>
        resolveAccessPolicy({
          UPLOAD_ORIGIN: ORIGIN,
          ACCESS_TEAM_DOMAIN: TEST_ACCESS_ISSUER,
          ACCESS_AUD: audience,
        }),
      ).toThrow("Cloudflare Access");
    },
  );
});

describe("Cloudflare Access enforcement", () => {
  beforeEach(async () => {
    await resetState();
    mockSuccessfulTurnstile("admin");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("admin API", () => {
    it("rejects an admin cookie without any Access token", async () => {
      const cookie = await createTestAdminSession({ withoutAccess: true });
      const response = await get("/api/admin/status", { Cookie: cookie });
      expect(response.status).toBe(401);
    });

    it("accepts a valid token in the Access header", async () => {
      const cookie = await createTestAdminSession({ withoutAccess: true });
      const response = await get("/api/admin/status", {
        Cookie: cookie,
        "Cf-Access-Jwt-Assertion": await signAccessJwt(),
      });
      expect(response.status).toBe(200);
    });

    it("accepts a valid token only in the CF_Authorization cookie", async () => {
      const cookie = await createTestAdminSession({ withoutAccess: true });
      const response = await get("/api/admin/status", {
        Cookie: `${cookie}; CF_Authorization=${await signAccessJwt()}`,
      });
      expect(response.status).toBe(200);
    });

    it("lets an invalid header take precedence over a valid cookie", async () => {
      const cookie = await createTestAdminSession();
      const response = await get("/api/admin/status", {
        Cookie: cookie,
        "Cf-Access-Jwt-Assertion": "not-a-token",
      });
      expect(response.status).toBe(401);
    });

    it("does not accept a valid Access token without an admin session", async () => {
      const response = await get("/api/admin/status", {
        "Cf-Access-Jwt-Assertion": await signAccessJwt(),
      });
      expect(response.status).toBe(401);
    });

    it("rejects invalid Access tokens", async () => {
      const now = Math.floor(Date.now() / 1000);
      const valid = await signAccessJwt();
      const [validHeader = "", validPayload = ""] = valid.split(".");
      const cases: Record<string, string> = {
        "wrong aud": await signAccessJwt({ claims: { aud: [SIBLING_AUD] } }),
        "wrong aud string": await signAccessJwt({ claims: { aud: SIBLING_AUD } }),
        "wrong iss": await signAccessJwt({
          claims: { iss: "https://other-team.cloudflareaccess.com" },
        }),
        expired: await signAccessJwt({ claims: { exp: now - 10 } }),
        "nbf in the future": await signAccessJwt({ claims: { nbf: now + 120 } }),
        "iat in the future": await signAccessJwt({ claims: { iat: now + 120 } }),
        "missing exp": await signAccessJwt({ claims: { exp: undefined } }),
        "alg none": await signAccessJwt({ header: { alg: "none" } }),
        "alg HS256": await signAccessJwt({ header: { alg: "HS256" } }),
        "wrong signing key": await signAccessJwt({ wrongKey: true }),
        "unknown kid": await signAccessJwt({ header: { kid: "unknown-kid" } }),
        "missing kid": await signAccessJwt({ header: { kid: undefined } }),
        "tampered payload": `${validHeader}.${validPayload}A.${valid.split(".")[2] ?? ""}`,
        garbage: "garbage",
        "two segments": `${validHeader}.${validPayload}`,
        oversized: "a".repeat(9000),
      };
      expect(TEST_ACCESS_KID).not.toBe("unknown-kid");

      const cookie = await createTestAdminSession({ withoutAccess: true });
      for (const [name, token] of Object.entries(cases)) {
        const viaHeader = await get("/api/admin/status", {
          Cookie: cookie,
          "Cf-Access-Jwt-Assertion": token,
        });
        expect(viaHeader.status, `${name} (header)`).toBe(401);
        const viaCookie = await get("/api/admin/status", {
          Cookie: `${cookie}; CF_Authorization=${token}`,
        });
        expect(viaCookie.status, `${name} (cookie)`).toBe(401);
      }
    });

    it("applies Access to encoded admin paths", async () => {
      const without = await createTestAdminSession({ withoutAccess: true });
      expect((await get("/api/%61dmin/status", { Cookie: without })).status).toBe(401);
      const withAccess = await createTestAdminSession({ token: "B".repeat(43) });
      expect((await get("/api/%61dmin/status", { Cookie: withAccess })).status).toBe(200);
    });
  });

  describe("admin login", () => {
    it("rejects login without Access before reading the body or calling Turnstile", async () => {
      const response = await login();
      expect(response.status).toBe(401);
      await expect(response.json()).resolves.toMatchObject({
        error: { code: "INVALID_REQUEST", message: "管理員驗證失敗。" },
      });
      expect(response.headers.get("Set-Cookie")).toBeNull();
      const siteverifyCalls = vi
        .mocked(globalThis.fetch)
        .mock.calls.filter(([input]) =>
          (input instanceof Request ? input.url : input.toString()).includes("siteverify"),
        );
      expect(siteverifyCalls).toHaveLength(0);
    });

    it("rejects login with an invalid Access token and sets no cookie", async () => {
      const response = await login({
        "Cf-Access-Jwt-Assertion": await signAccessJwt({ wrongKey: true }),
      });
      expect(response.status).toBe(401);
      expect(response.headers.get("Set-Cookie")).toBeNull();
    });

    it("issues a __Host- session cookie when Access is valid", async () => {
      const response = await login({ "Cf-Access-Jwt-Assertion": await signAccessJwt() });
      expect(response.status).toBe(200);
      const setCookie = response.headers.get("Set-Cookie") ?? "";
      expectSessionCookieAttributes(setCookie, ADMIN_SESSION_COOKIE);
      expect(setCookie).not.toContain(TEST_ADMIN_TOKEN);
    });
  });

  describe("session endpoints", () => {
    it("sets a __Host- invitation session cookie on exchange", async () => {
      vi.restoreAllMocks();
      mockSuccessfulTurnstile("invite");
      const token = "I".repeat(43);
      const now = Math.floor(Date.now() / 1000);
      await createInvitation(env.DB, {
        id: "access-invitation",
        tokenHash: await createInvitationTokenHash(env.DELETE_TOKEN_PEPPER, token),
        label: "測試邀請",
        maxFiles: 10,
        unlimitedFiles: false,
        maxBytes: 1024,
        canUpload: true,
        createdAt: now - 1,
        expiresAt: now + 86_400,
      });
      const response = await exports.default.fetch(
        new Request(`${ORIGIN}/api/invitations/exchange`, {
          method: "POST",
          headers: { "CF-Connecting-IP": "198.51.100.50", "Content-Type": "application/json" },
          body: JSON.stringify({ token, turnstileToken: "test-invitation-challenge" }),
        }),
      );
      expect(response.status).toBe(200);
      expectSessionCookieAttributes(
        response.headers.get("Set-Cookie") ?? "",
        INVITATION_SESSION_COOKIE,
      );
    });

    it("limits GET /api/files to the invitation session when the admin lacks Access", async () => {
      const cookie = await createTestAdminSession({ withoutAccess: true });
      const denied = await get("/api/files", { Cookie: cookie });
      expect(denied.status).toBe(401);
      await expect(denied.json()).resolves.toMatchObject({
        error: { code: "INVITATION_REQUIRED" },
      });

      const allowed = await get("/api/files", {
        Cookie: cookie,
        "Cf-Access-Jwt-Assertion": await signAccessJwt(),
      });
      expect(allowed.status).toBe(200);
    });

    it("reports the admin capability only with a valid Access identity", async () => {
      const cookie = await createTestAdminSession({ withoutAccess: true });
      await expect(
        (await get("/api/session/capabilities", { Cookie: cookie })).json(),
      ).resolves.toEqual({ admin: false });
      const withAccess = await get("/api/session/capabilities", {
        Cookie: cookie,
        "Cf-Access-Jwt-Assertion": await signAccessJwt(),
      });
      await expect(withAccess.json()).resolves.toEqual({ admin: true });
    });

    it("serves invitation sessions without any Access token", async () => {
      mockSuccessfulTurnstile("invite");
      const cookie = await createTestInvitationSession();
      const response = await get("/api/files", { Cookie: cookie });
      expect(response.status).toBe(200);
    });
  });
});

describe("enforced Content-Security-Policy", () => {
  beforeEach(async () => {
    await resetState();
    mockSuccessfulTurnstile();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is enforced on API responses and never report-only", async () => {
    const response = await get("/api/health", {});
    const policy = response.headers.get("Content-Security-Policy") ?? "";
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).toContain("img-src 'self' data: https://cdn.example.test");
    expect(response.headers.has("Content-Security-Policy-Report-Only")).toBe(false);
  });

  it("keeps the stored-file policies on /p and /d responses", async () => {
    const cookie = await createTestInvitationSession();
    async function uploadFile(
      filename: string,
      bytes: Uint8Array,
      declaredMime: string,
    ): Promise<CompletedUpload> {
      const reserve = await exports.default.fetch(
        new Request(`${ORIGIN}/api/uploads/reserve`, {
          method: "POST",
          headers: {
            "CF-Connecting-IP": "203.0.113.200",
            "Content-Type": "application/json",
            Cookie: cookie,
            Origin: TEST_UPLOAD_ORIGIN,
          },
          body: JSON.stringify({ filename, sizeBytes: bytes.byteLength, declaredMime }),
        }),
      );
      expect(reserve.status).toBe(200);
      const reservation = await reserve.json<{ uploadUrl: string }>();
      const response = await exports.default.fetch(
        new Request(`${ORIGIN}${reservation.uploadUrl}`, {
          method: "PUT",
          headers: {
            "Content-Length": String(bytes.byteLength),
            "Content-Type": "application/octet-stream",
            Cookie: cookie,
            Origin: TEST_UPLOAD_ORIGIN,
          },
          body: bytes,
        }),
      );
      expect(response.status).toBe(200);
      return response.json<CompletedUpload>();
    }

    const image = await uploadFile(
      "photo.jpg",
      new Uint8Array([0xff, 0xd8, 0xff, 0x11, 0x22, 0xd9]),
      "image/jpeg",
    );
    const archive = await uploadFile(
      "archive.zip",
      new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00]),
      "application/zip",
    );

    const preview = await get(`/p/${image.id}`, {});
    expect(preview.status).toBe(200);
    expect(preview.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");
    expect(preview.headers.has("Content-Security-Policy-Report-Only")).toBe(false);

    const download = await get(`/d/${archive.id}`, {});
    expect(download.status).toBe(200);
    expect(download.headers.get("Content-Security-Policy")).toBe("sandbox");
    expect(download.headers.has("Content-Security-Policy-Report-Only")).toBe(false);
  });
});
