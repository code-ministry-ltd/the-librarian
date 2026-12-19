import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

// Primary v2 routes plus archived v1 landing/representative routes checked in
// both Reading Room palettes (Manuscript light / Scriptorium dark).
const ROUTES = [
  "/",
  "/start-here/what-is-the-librarian/",
  "/start-here/install/",
  "/guides/dashboard/",
  "/reference/mcp-verbs/",
  "/reference/cli/",
  "/reference/primer/",
  "/v1/",
  "/v1/start-here/what-is-the-librarian/",
  "/v1/connect/opencode/",
];
const THEMES = ["light", "dark"] as const;

const WCAG_AA_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];

test("Expressive Code blocks are keyboard-focusable and scroll with arrow keys", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/v1/connect/opencode/");
  await page.waitForLoadState("networkidle");
  await page.evaluate(() => document.fonts.ready);

  const codeBlocks = page.locator(".expressive-code pre");
  const focusableValues = await codeBlocks.evaluateAll((blocks) =>
    blocks.map((block) => block.getAttribute("tabindex")),
  );
  expect(focusableValues.length).toBeGreaterThan(0);
  expect(focusableValues.every((value) => value === "0")).toBe(true);

  const scrollableBlock = page.locator('.expressive-code pre[data-language="sh"]').first();
  const dimensions = await scrollableBlock.evaluate((block) => ({
    width: block.clientWidth,
    scrollWidth: block.scrollWidth,
  }));
  expect(dimensions.scrollWidth).toBeGreaterThan(dimensions.width);
  await scrollableBlock.scrollIntoViewIfNeeded();
  await scrollableBlock.press("ArrowRight");
  await expect.poll(() => scrollableBlock.evaluate((block) => block.scrollLeft)).toBeGreaterThan(0);
});

for (const route of ROUTES) {
  for (const theme of THEMES) {
    test(`${route} meets WCAG 2.1 AA in ${theme} mode`, async ({ page }) => {
      await page.goto(route);
      await page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);

      await page.waitForLoadState("networkidle");
      await page.evaluate(() => document.fonts.ready);

      const results = await new AxeBuilder({ page }).withTags(WCAG_AA_TAGS).analyze();

      const summary = results.violations.map((v) => ({
        id: v.id,
        impact: v.impact,
        help: v.help,
        nodes: v.nodes.map((n) => ({
          target: n.target,
          data: [...n.any, ...n.none].map((c) => c.data),
        })),
      }));
      expect(summary, JSON.stringify(summary, null, 2)).toEqual([]);
    });
  }
}
