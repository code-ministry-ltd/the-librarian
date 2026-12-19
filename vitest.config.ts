import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["scripts/**/*.test.{js,mjs,ts}", "integrations/_shared/**/*.test.{js,mjs,ts}"],
  },
});
