import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: {
        configPath: "./wrangler.jsonc",
      },
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations(path.join(import.meta.dirname, "migrations")),
          TURNSTILE_SECRET_KEY: "test-turnstile-secret",
          DELETE_TOKEN_PEPPER: "test-delete-token-pepper-32-bytes-minimum",
          IP_HASH_PEPPER: "test-ip-hash-pepper-32-bytes-minimum",
          ADMIN_TOKEN: "test-admin-token-32-bytes-minimum-0123456789",
          UPLOAD_ACCESS_CODE: "",
          UPLOADS_ENABLED: "true",
          UPLOAD_ORIGIN: "https://upload.example.test",
          CDN_ORIGIN: "https://cdn.example.test",
          // Access is enforced in tests; test/helpers.ts serves the matching signing keys.
          ACCESS_TEAM_DOMAIN: "https://test-team.cloudflareaccess.com",
          ACCESS_AUD: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        },
      },
    })),
  ],
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: ["./test/apply-migrations.ts"],
  },
});
