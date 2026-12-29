// @ts-check
import sitemap from "@astrojs/sitemap";
import starlight from "@astrojs/starlight";
import { defineConfig } from "astro/config";
import starlightLinksValidator from "starlight-links-validator";

/** @typedef {{ type: string; tagName?: string; properties?: Record<string, unknown>; children?: HastNode[] }} HastNode */

export default defineConfig({
  site: "https://librarian-docs.codeministry.net",
  output: "static",
  redirects: {
    "/guides/chronicle/": "/v1/guides/journal/",
  },
  integrations: [
    starlight({
      title: "The Librarian",
      description:
        "Operating guide for The Librarian 2.0 — lossless transcript memory, read-only SQL search, and token analytics for AI agents.",
      components: {
        Head: "./src/components/Head.astro",
        SiteTitle: "./src/components/SiteTitle.astro",
        ThemeProvider: "./src/components/ThemeProvider.astro",
        Footer: "./src/components/Footer.astro",
      },
      expressiveCode: {
        plugins: [
          {
            name: "keyboard-accessible-code-blocks",
            hooks: {
              postprocessRenderedBlock({ renderData }) {
                /** @param {HastNode} node */
                const makePreFocusable = (node) => {
                  if (node.type !== "element") return;
                  if (node.tagName === "pre") {
                    node.properties ??= {};
                    node.properties.tabIndex = 0;
                  }
                  for (const child of node.children ?? []) makePreFocusable(child);
                };
                makePreFocusable(renderData.blockAst);
              },
            },
          },
        ],
      },
      plugins: [starlightLinksValidator()],
      customCss: [
        "@fontsource/fraunces/400.css",
        "@fontsource/fraunces/500.css",
        "@fontsource/newsreader/400.css",
        "@fontsource/newsreader/500.css",
        "@fontsource/ibm-plex-mono/400.css",
        "@fontsource/ibm-plex-mono/500.css",
        "./src/styles/reading-room.css",
      ],
      social: [
        {
          icon: "github",
          label: "GitHub",
          href: "https://github.com/code-ministry-ltd/the-librarian",
        },
      ],
      sidebar: [
        {
          label: "Start here (v2)",
          items: [
            { slug: "start-here/what-is-the-librarian" },
            { slug: "start-here/install" },
            { slug: "start-here/upgrading-from-v1" },
            { slug: "guides/dashboard" },
            { slug: "guides/private-mode" },
            { slug: "guides/cloud-and-teams" },
          ],
        },
        {
          label: "Connect your agent (v2)",
          items: [
            { slug: "connect/claude-code" },
            { slug: "connect/codex" },
            { slug: "connect/opencode" },
            { slug: "connect/pi" },
            { slug: "connect/hermes" },
            { slug: "connect/antigravity" },
            { slug: "connect/aeven" },
            { slug: "connect/deepseek-harness" },
          ],
        },
        {
          label: "Reference (v2)",
          items: [
            { slug: "reference/mcp-verbs" },
            { slug: "reference/cli" },
            { slug: "reference/primer" },
            { slug: "reference/settings" },
          ],
        },
        {
          label: "v1 Documentation (Legacy)",
          collapsed: true,
          items: [
            { slug: "v1", label: "v1 Home" },
            {
              label: "Start here",
              collapsed: true,
              items: [
                { slug: "v1/start-here/what-is-the-librarian" },
                { slug: "v1/start-here/install" },
                { slug: "v1/start-here/first-run" },
              ],
            },
            {
              label: "Connect your agent",
              collapsed: true,
              items: [
                { slug: "v1/connect/claude-code" },
                { slug: "v1/connect/codex" },
                { slug: "v1/connect/opencode" },
                { slug: "v1/connect/hermes" },
                { slug: "v1/connect/pi" },
                { slug: "v1/connect/antigravity" },
                { slug: "v1/connect/aeven" },
                { slug: "v1/connect/deepseek-harness" },
              ],
            },
            {
              label: "Using the dashboard",
              collapsed: true,
              items: [
                { slug: "v1/dashboard" },
                { slug: "v1/dashboard/memories" },
                { slug: "v1/dashboard/proposals" },
                { slug: "v1/dashboard/flagged" },
                { slug: "v1/dashboard/archive" },
                { slug: "v1/dashboard/analytics" },
                { slug: "v1/dashboard/handoffs" },
                { slug: "v1/dashboard/curator" },
                { slug: "v1/dashboard/vault" },
                { slug: "v1/dashboard/activity" },
                { slug: "v1/dashboard/logs" },
                { slug: "v1/dashboard/health" },
                { slug: "v1/dashboard/settings" },
              ],
            },
            {
              label: "Operating guides",
              collapsed: true,
              items: [
                { slug: "v1/guides/reviewing-proposals" },
                { slug: "v1/guides/working-with-references" },
                { slug: "v1/guides/handoff-takeover" },
                { slug: "v1/guides/private-mode" },
                { slug: "v1/guides/backups-restore" },
                { slug: "v1/guides/configuring-the-curator" },
                { slug: "v1/guides/journal" },
                { slug: "v1/guides/importing-conversations" },
              ],
            },
            {
              label: "Reference",
              collapsed: true,
              items: [
                { slug: "v1/reference/mcp-verbs" },
                { slug: "v1/reference/slash-commands" },
                { slug: "v1/reference/cli" },
                { slug: "v1/reference/primer" },
                { slug: "v1/reference/capture-matrix" },
              ],
            },
            {
              label: "Deploy & operate",
              collapsed: true,
              items: [
                { slug: "v1/deploy-and-operate/self-host" },
                { slug: "v1/deploy-and-operate/manual-install" },
                { slug: "v1/deploy-and-operate/auth-and-secrets" },
              ],
            },
            {
              label: "Extend the Librarian",
              collapsed: true,
              items: [{ slug: "v1/extend/extension-api" }],
            },
          ],
        },
      ],
    }),
    // The 1.x docs are noindex, so keep them out of the sitemap too.
    sitemap({ filter: (page) => !new URL(page).pathname.startsWith("/v1/") }),
  ],
});
