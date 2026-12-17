import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 30_000,
    env: { N8N2APP_LOG: "quiet", N8N2APP_MAX_WAIT_MS: "0" },
  },
});
