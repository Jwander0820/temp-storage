import { env, exports } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeEach, vi } from "vitest";
import { installDefaultFetchRouter, signAccessJwt } from "./helpers";

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

// The Worker caches Access signing keys per isolate. Warm that cache once, before any test spies on
// fetch, so later call-count assertions only see the requests a test is about.
installDefaultFetchRouter();
await exports.default.fetch(
  new Request("https://upload.example.test/api/admin/session", {
    method: "POST",
    headers: {
      "CF-Connecting-IP": "192.0.2.250",
      "Cf-Access-Jwt-Assertion": await signAccessJwt(),
      "Content-Type": "application/json",
    },
    body: "{}",
  }),
);
vi.restoreAllMocks();

beforeEach(() => {
  installDefaultFetchRouter();
});
