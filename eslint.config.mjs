// @ts-check
import { builtinModules } from "node:module";
import js from "@eslint/js";
import vitest from "@vitest/eslint-plugin";
import reactHooks from "eslint-plugin-react-hooks";
import unicorn from "eslint-plugin-unicorn";
import globals from "globals";
import tseslint from "typescript-eslint";

const BARE_NODE_BUILTINS = builtinModules.filter((name) => !name.startsWith("node:"));

export default tseslint.config(
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "**/dist-app/**",
      "**/.astro/**",
      "**/.tmp/**",
      "**/.wrangler/**",
      "**/coverage/**",
      "**/public/**",
      "pnpm-lock.yaml",
      // Remaining v1 integrations upgraded in PR 3B (Pi, Cordis, Hermes).
      "integrations/pi/**",
      "integrations/cordis/**",
      "integrations/hermes/**",
      // OpenCode TS plugin imports Bun-runtime peer `@opencode-ai/plugin`.
      "integrations/opencode/plugin/librarian-capture.ts",
      // Local untracked planning scratch, if present.
      "tasks/**",
    ],
  },

  js.configs.recommended,

  {
    files: ["**/*.{js,mjs,cjs,ts,tsx}"],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: "module",
      globals: {
        ...globals.node,
      },
    },
    plugins: {
      unicorn,
    },
    rules: {
      "no-empty": ["error", { allowEmptyCatch: true }],
      "no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "unicorn/prefer-node-protocol": "error",
      "unicorn/no-instanceof-builtins": "error",
    },
  },

  ...tseslint.configs.recommended.map((config) => ({
    ...config,
    files: ["**/*.{ts,tsx}"],
  })),
  {
    files: ["**/*.{ts,tsx}"],
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/ban-ts-comment": [
        "error",
        {
          "ts-ignore": true,
          "ts-expect-error": "allow-with-description",
          "ts-nocheck": true,
          "ts-check": false,
          minimumDescriptionLength: 10,
        },
      ],
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "no-unused-vars": "off",
    },
  },

  // Runtime-purity guard: @the-librarian/core runs identically in Node 24 LTS
  // and Cloudflare workerd. Zero Node.js or Cloudflare runtime imports allowed.
  // (Global purity is enforced by packages/core/tsconfig.json `"types": []`.)
  {
    files: ["packages/core/src/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: BARE_NODE_BUILTINS.map((name) => ({
            name,
            message:
              "@the-librarian/core must stay pure Web-Standard TypeScript (no Node built-ins).",
          })),
          patterns: [
            {
              group: ["node:*", "cloudflare:*", "@cloudflare/*", "wrangler"],
              message:
                "@the-librarian/core must stay free of Node and Cloudflare runtime imports so it runs in both Node 24 and workerd.",
            },
          ],
        },
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "ImportExpression[source.value=/^(node:|cloudflare:|@cloudflare\\/|wrangler$)/]",
          message:
            "@the-librarian/core must stay free of dynamic Node and Cloudflare runtime imports.",
        },
      ],
    },
  },

  {
    files: ["packages/web/**/*.{ts,tsx}"],
    languageOptions: {
      globals: {
        ...globals.browser,
      },
    },
    plugins: {
      "react-hooks": reactHooks,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
    },
  },

  {
    files: ["**/*.{test,spec}.{js,mjs,ts,tsx}", "**/tests/**/*.{js,mjs,ts,tsx}"],
    plugins: { vitest },
    rules: {
      ...vitest.configs.recommended.rules,
      "vitest/expect-expect": ["error", { assertFunctionNames: ["expect", "run*Contract"] }],
    },
  },
);
