import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JSON_BODY_MAX_BYTES } from "../src/middleware/request-protection";
import {
  INVITATION_SESSION_COOKIE,
  createTestAdminSession,
  createTestInvitationSession,
  mockSuccessfulTurnstile,
  resetState,
  TEST_ADMIN_TOKEN,
  TEST_UPLOAD_ORIGIN,
} from "./helpers";

function oversizedJson(): string {
  return JSON.stringify({ padding: "x".repeat(JSON_BODY_MAX_BYTES) });
}

describe("public request protections", () => {
  beforeEach(async () => {
    await resetState();
    mockSuccessfulTurnstile();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("publishes the configured origins for client file URL validation", async () => {
    const response = await exports.default.fetch(`${TEST_UPLOAD_ORIGIN}/api/config`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      uploadOrigin: env.UPLOAD_ORIGIN,
      cdnOrigin: env.CDN_ORIGIN,
    });
  });

  it("rejects oversized JSON bodies on every JSON mutation route", async () => {
    vi.spyOn(env.INVITATION_EXCHANGE_RATE_LIMITER, "limit").mockResolvedValue({ success: true });
    vi.spyOn(env.ADMIN_LOGIN_RATE_LIMITER, "limit").mockResolvedValue({ success: true });
    const [adminCookie, invitationCookie] = await Promise.all([
      createTestAdminSession(),
      createTestInvitationSession(),
    ]);
    const body = oversizedJson();
    const requests = [
      new Request("https://upload.example.test/api/invitations/exchange", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      }),
      new Request("https://upload.example.test/api/admin/session", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
          "Content-Type": "application/json",
        },
        body,
      }),
      new Request("https://upload.example.test/api/admin/invitations", {
        method: "POST",
        headers: {
          Cookie: adminCookie,
          "Content-Type": "application/json",
          Origin: TEST_UPLOAD_ORIGIN,
        },
        body,
      }),
      new Request("https://upload.example.test/api/uploads/reserve", {
        method: "POST",
        headers: {
          Cookie: invitationCookie,
          "Content-Type": "application/json",
          Origin: TEST_UPLOAD_ORIGIN,
        },
        body,
      }),
    ];

    for (const request of requests) {
      const response = await exports.default.fetch(request);
      expect(response.status, new URL(request.url).pathname).toBe(413);
      await expect(response.json()).resolves.toMatchObject({
        error: { code: "REQUEST_BODY_TOO_LARGE" },
      });
    }
  });

  it("returns a client error for malformed invitation JSON without calling Turnstile", async () => {
    vi.spyOn(env.INVITATION_EXCHANGE_RATE_LIMITER, "limit").mockResolvedValue({ success: true });
    const response = await exports.default.fetch(
      new Request("https://upload.example.test/api/invitations/exchange", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{",
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "INVALID_REQUEST" },
    });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("rate limits invitation exchange before parsing or Turnstile verification", async () => {
    vi.spyOn(env.INVITATION_EXCHANGE_RATE_LIMITER, "limit").mockResolvedValue({ success: false });
    const response = await exports.default.fetch(
      new Request("https://upload.example.test/api/invitations/exchange", {
        method: "POST",
        headers: {
          "CF-Connecting-IP": "198.51.100.40",
          "Content-Type": "application/json",
        },
        body: "{}",
      }),
    );

    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("60");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("rate limits public file capabilities before D1 and R2 work", async () => {
    vi.spyOn(env.PUBLIC_FILE_RATE_LIMITER, "limit").mockResolvedValue({ success: false });
    const fileId = "A".repeat(22);
    const requests = [
      new Request(`https://upload.example.test/api/files/${fileId}`),
      new Request(`https://upload.example.test/p/${fileId}`),
      new Request(`https://upload.example.test/d/${fileId}`, { method: "HEAD" }),
    ];

    for (const request of requests) {
      const response = await exports.default.fetch(request);
      expect(response.status, `${request.method} ${new URL(request.url).pathname}`).toBe(429);
      expect(response.headers.get("Retry-After")).toBe("60");
    }
  });

  it("rate limits delete capabilities with a dedicated lower-volume bucket", async () => {
    vi.spyOn(env.DELETE_MUTATION_RATE_LIMITER, "limit").mockResolvedValue({ success: false });
    const fileId = "A".repeat(22);
    const requests = [
      new Request(`https://upload.example.test/api/delete/${fileId}`, { method: "DELETE" }),
      new Request(`https://upload.example.test/api/files/${fileId}`, { method: "DELETE" }),
    ];

    for (const request of requests) {
      const response = await exports.default.fetch(request);
      expect(response.status).toBe(429);
      expect(response.headers.get("Retry-After")).toBe("60");
    }
  });

  it("rate limits reservation and upload mutations before session or storage work", async () => {
    vi.spyOn(env.UPLOAD_MUTATION_RATE_LIMITER, "limit").mockResolvedValue({ success: false });
    const requests = [
      new Request("https://upload.example.test/api/uploads/reserve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      }),
      new Request(`https://upload.example.test/api/uploads/${"A".repeat(22)}`, {
        method: "PUT",
        body: new Uint8Array([1]),
      }),
    ];

    for (const request of requests) {
      const response = await exports.default.fetch(request);
      expect(response.status, `${request.method} ${new URL(request.url).pathname}`).toBe(429);
      expect(response.headers.get("Retry-After")).toBe("60");
    }
  });

  it("rejects malformed capability tokens before protected lookups", async () => {
    const fileId = "A".repeat(22);
    const invalidDelete = await exports.default.fetch(
      new Request(`https://upload.example.test/api/files/${fileId}`, {
        method: "DELETE",
        headers: { Authorization: `DeleteToken ${"A".repeat(44)}` },
      }),
    );
    expect(invalidDelete.status).toBe(403);
    await expect(invalidDelete.json()).resolves.toMatchObject({
      error: { code: "INVALID_DELETE_TOKEN" },
    });

    const invalidInvitationSession = await exports.default.fetch(
      new Request("https://upload.example.test/api/storage", {
        headers: { Cookie: `${INVITATION_SESSION_COOKIE}=${"A".repeat(44)}` },
      }),
    );
    expect(invalidInvitationSession.status).toBe(401);
  });

  it("enforces the tightened CSP without a report-only header", async () => {
    const response = await exports.default.fetch(
      new Request("https://upload.example.test/api/health"),
    );
    const policy = response.headers.get("Content-Security-Policy");
    expect(response.headers.has("Content-Security-Policy-Report-Only")).toBe(false);
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).toContain("img-src 'self' data: https://cdn.example.test");
    expect(policy).toContain("media-src 'self' blob: https://cdn.example.test");
    expect(policy).not.toMatch(/img-src[^;]*\shttps:(?:\s|;)/u);
  });
});

describe("same-origin session mutation protection", () => {
  beforeEach(async () => {
    await resetState();
    mockSuccessfulTurnstile();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("rejects missing, null, and sibling origins without revoking the admin session", async () => {
    const cookie = await createTestAdminSession();
    for (const origin of [undefined, "null", "https://cdn.example.test"]) {
      const headers = new Headers({ Cookie: cookie });
      if (origin !== undefined) {
        headers.set("Origin", origin);
      }
      const response = await exports.default.fetch(
        new Request("https://upload.example.test/api/admin/sessions/revoke-all", {
          method: "POST",
          headers,
        }),
      );
      expect(response.status, origin ?? "missing Origin").toBe(403);
      await expect(response.json()).resolves.toMatchObject({
        error: { code: "INVALID_REQUEST" },
      });
    }

    const session = await exports.default.fetch(
      new Request("https://upload.example.test/api/admin/session", {
        headers: { Cookie: cookie },
      }),
    );
    expect(session.status).toBe(200);
  });

  it("rejects a sibling origin before an admin reconciliation reaches R2", async () => {
    const cookie = await createTestAdminSession();
    const list = vi.spyOn(env.FILES, "list");
    const response = await exports.default.fetch(
      new Request("https://upload.example.test/api/admin/reconcile", {
        method: "POST",
        headers: { Cookie: cookie, Origin: "https://cdn.example.test" },
      }),
    );

    expect(response.status).toBe(403);
    expect(list).not.toHaveBeenCalled();
  });

  it("preserves invitation logout behavior for the exact upload origin", async () => {
    const cookie = await createTestInvitationSession();
    const rejected = await exports.default.fetch(
      new Request("https://upload.example.test/api/invitations/session", {
        method: "DELETE",
        headers: { Cookie: cookie, Origin: "https://cdn.example.test" },
      }),
    );
    expect(rejected.status).toBe(403);

    const accepted = await exports.default.fetch(
      new Request("https://upload.example.test/api/invitations/session", {
        method: "DELETE",
        headers: { Cookie: cookie, Origin: TEST_UPLOAD_ORIGIN },
      }),
    );
    expect(accepted.status).toBe(204);
    const session = await exports.default.fetch(
      new Request("https://upload.example.test/api/invitations/session", {
        headers: { Cookie: cookie },
      }),
    );
    expect(session.status).toBe(401);
  });
});

// Hono <= 4.13.15 skipped wildcard middleware for these paths (GHSA-h7mg-cq63-vhpq).
describe("encoded line terminator paths", () => {
  const ENCODED_LINE_TERMINATORS = ["%0A", "%0D", "%E2%80%A8", "%E2%80%A9"];

  beforeEach(async () => {
    await resetState();
  });

  it("keeps the global security headers on unmatched paths", async () => {
    for (const terminator of ENCODED_LINE_TERMINATORS) {
      const response = await exports.default.fetch(
        new Request(`${TEST_UPLOAD_ORIGIN}/api/health${terminator}`),
      );
      expect(response.status, terminator).toBe(404);
      expect(response.headers.get("X-Frame-Options"), terminator).toBe("DENY");
      expect(response.headers.get("X-Content-Type-Options"), terminator).toBe("nosniff");
      expect(response.headers.get("Referrer-Policy"), terminator).toBe("no-referrer");
      expect(response.headers.get("Content-Security-Policy"), terminator).toContain(
        "frame-ancestors 'none'",
      );
      expect(response.headers.get("X-Request-Id"), terminator).toBeTruthy();
    }
  });

  it("requires an admin session before admin routing", async () => {
    for (const terminator of ENCODED_LINE_TERMINATORS) {
      const response = await exports.default.fetch(
        new Request(`${TEST_UPLOAD_ORIGIN}/api/admin/status${terminator}`),
      );
      expect(response.status, terminator).toBe(401);
      await expect(response.json(), terminator).resolves.toMatchObject({
        error: { code: "INVALID_REQUEST" },
      });
    }
  });

  it("rejects cross-origin session mutations before routing", async () => {
    const cookie = await createTestAdminSession();
    for (const terminator of ENCODED_LINE_TERMINATORS) {
      const response = await exports.default.fetch(
        new Request(`${TEST_UPLOAD_ORIGIN}/api/admin/sessions/revoke-all${terminator}`, {
          method: "POST",
          headers: { Cookie: cookie, Origin: "https://cdn.example.test" },
        }),
      );
      expect(response.status, terminator).toBe(403);
    }
  });
});
