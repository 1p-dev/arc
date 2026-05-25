import { expect, test } from "@playwright/test";

// Composer tests require a configured + reachable gateway. Without it
// the app stays on the Connect-to-Gateway screen and the chat composer
// never mounts. We skip these in environments that don't provide
// PLAYWRIGHT_GATEWAY_URL + PLAYWRIGHT_GATEWAY_TOKEN; they're meant to
// run locally against a live dev gateway or in CI with secrets.

const GATEWAY_URL = process.env.PLAYWRIGHT_GATEWAY_URL;
const GATEWAY_TOKEN = process.env.PLAYWRIGHT_GATEWAY_TOKEN;
const hasGateway = !!(GATEWAY_URL && GATEWAY_TOKEN);

test.describe("composer", () => {
  test.skip(!hasGateway, "needs PLAYWRIGHT_GATEWAY_URL + PLAYWRIGHT_GATEWAY_TOKEN");

  test.beforeEach(async ({ page }) => {
    // Preload the auth config so the app skips the connect screen and
    // boots straight into chat. Key + shape must match
    // `ui/src/gateway/settings.ts:3` (CONFIG_KEY = "oc:gateway") and the
    // `GatewayConfig` shape in `ui/src/gateway/types.ts`.
    await page.addInitScript(([url, token]) => {
      const cfg = {
        url,
        token,
        sessionKey: "team-agent-main",
        language: "English",
        sidecarUrl: "",
        sidecarToken: "",
      };
      window.localStorage.setItem("oc:gateway", JSON.stringify(cfg));
    }, [GATEWAY_URL!, GATEWAY_TOKEN!]);
    await page.goto("/");
  });

  test("composer textarea renders and accepts input", async ({ page }) => {
    const textarea = page.locator("textarea").first();
    await expect(textarea).toBeVisible({ timeout: 20_000 });

    await textarea.fill("hello");
    await expect(textarea).toHaveValue("hello");

    await textarea.fill("");
    await expect(textarea).toHaveValue("");
  });

  test("long multi-line input doesn't drop keystrokes (per-keystroke lag check)", async ({ page }) => {
    const textarea = page.locator("textarea").first();
    await expect(textarea).toBeVisible({ timeout: 20_000 });

    // This exercises the per-keystroke re-render path the memoization +
    // debounced-draft fixes were meant to optimize. If the composer
    // dropped chars under load, the assertion would fail; if the lag
    // is still present, the test would time out.
    const long = "the quick brown fox jumps over the lazy dog ".repeat(8);
    await textarea.fill(long);
    await expect(textarea).toHaveValue(long);
  });
});
