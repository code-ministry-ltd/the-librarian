import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./tests/workerd/wrangler.jsonc" },
      remoteBindings: false,
    }),
  ],
  test: {
    include: ["tests/**/*.unit.test.ts", "tests/workerd/**/*.workerd.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
