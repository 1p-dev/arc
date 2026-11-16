/**
 * The Voice pages say, before any call is tried, when a voice provider's connection takes no live call
 * (private-repo/1p/plans/one-provider-connection/, phase 7): a provider connected with an endpoint of
 * its own (a gateway or a proxy) speaks replies there, but the voice bot reaches the provider only at its public
 * address, so a call on it is refused. `voice.connections` answers `liveCalls: false` with the sentence the call would
 * be refused with, and the Voice Test page and the agent's Voice tab show it.
 *
 * Gateway-agnostic: the page is the Voice gallery (ui/dev-cards/gallery-voice.tsx), whose stand-in answers the voice
 * RPCs in the runtime's shapes. From ui/:
 *
 *   npx playwright test --project=chromium voice-live-calls.spec.ts
 */
import { expect, test, type Page } from "@playwright/test";

const GALLERY = "/dev-cards/gallery-voice.html";
const SENTENCE = /live calls reach OpenAI only at its public address/;

async function open(page: Page, query: Record<string, string>) {
  await page.goto(`${GALLERY}?${new URLSearchParams(query)}`);
}

test.use({ viewport: { width: 1280, height: 860 } });

test("the Voice Test page names a provider on an endpoint of its own before a call, and the call can still be tried", async ({ page }) => {
  await open(page, { view: "page", scenario: "own-endpoint" });
  const setup = page.getByTestId("voice-call-setup");
  await expect(setup.getByRole("heading", { name: "Call setup" })).toBeVisible({ timeout: 60_000 });

  const notice = setup.locator("[data-voice-live-call-notice]");
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("No live calls on OpenAI");
  await expect(notice).toContainText(SENTENCE);
  // Still a connection: no "connect a voice provider" notice, and both providers listed as connected.
  await expect(setup.locator("[data-voice-connect-setup]")).toHaveCount(0);
  await expect(setup).toContainText("ElevenLabs, OpenAI");
  await expect(page.getByRole("button", { name: "Start call" })).toBeEnabled();
});

test("the Voice Test page says nothing about live calls when every provider is on its public address", async ({ page }) => {
  await open(page, { view: "page", scenario: "public" });
  const setup = page.getByTestId("voice-call-setup");
  await expect(setup).toContainText("ElevenLabs, OpenAI", { timeout: 60_000 });
  await expect(setup.locator("[data-voice-live-call-notice]")).toHaveCount(0);
});

test("the agent's Voice tab says its provider takes no live call, lists its voices, and keeps fast voice off", async ({ page }) => {
  await open(page, { view: "agent", scenario: "own-endpoint" });
  const section = page.getByTestId("agent-voice");
  await expect(section.getByRole("heading", { name: "Voice", level: 2 })).toBeVisible({ timeout: 60_000 });

  const notice = section.locator("[data-voice-live-call-notice]");
  await expect(notice).toBeVisible();
  await expect(notice).toContainText(SENTENCE);
  // Spoken replies run on that endpoint, so its voices are listed to choose from.
  await expect(section.getByText("Marin")).toBeVisible();
  // A realtime call is a live call on OpenAI Realtime, so the Call mode cannot be Realtime.
  const realtime = page.getByRole("group", { name: "Call mode" }).getByRole("radio", { name: "Realtime" });
  await expect(realtime).toBeDisabled();
  await expect(section).toContainText("Realtime needs OpenAI connected without an endpoint of its own");
});

test("the agent's Voice tab shows no live-call notice, and fast voice can be turned on, on the public address", async ({ page }) => {
  await open(page, { view: "agent", scenario: "public" });
  const section = page.getByTestId("agent-voice");
  await expect(section.getByText("Marin")).toBeVisible({ timeout: 60_000 });
  await expect(section.locator("[data-voice-live-call-notice]")).toHaveCount(0);
  await expect(page.getByRole("group", { name: "Call mode" }).getByRole("radio", { name: "Realtime" })).toBeEnabled();
});
