import { expect, test, type Locator, type Page } from "@playwright/test";
import { OPEN_CHAT, chatAnswers } from "./chat-gateway-answers";
import { fakeInboxGateway } from "./inbox-undo-toast-gateway";

/**
 * The model picker and its info window in the four places they open: over the scheduled-task form's sheet, in an
 * agent's routing editor, on a harness agent's model page and in a chat (which has a picker of its own and shares the
 * info window). In each they take presses, and once they are closed the page takes presses and scrolls.
 *
 * The app itself on the dev server, over a stand-in gateway with invented models, agents and one scheduled task.
 */

const effort = { levels: ["low", "medium", "high"], native: "medium", default: "medium" };
const MODELS = [["claude-opus-5", "Claude Opus 5"], ["claude-haiku-5", "Claude Haiku 5"]].map(([id, name]) => ({
  provider: "anthropic", id, name, connected: true, contextWindow: 1_000_000, reasoning: true, input: ["text"],
  capabilities: { agentic: "native" }, billing: "in_your_plan", effort,
}));
const HARNESS = {
  id: "claude", displayName: "Claude Code", seeded: false, machine: null, mayChange: "folder", reach: "folder",
  readOnly: false, model: null, models: [], mcpServers: [], routingProfile: null,
};
const TASK = {
  id: "job-1", name: "Morning briefing", enabled: true, createdAtMs: 1, updatedAtMs: 1,
  schedule: { kind: "cron", expr: "0 7 * * *" }, sessionTarget: "isolated", wakeMode: "now",
  payload: { kind: "agentTurn", message: "Brief me" }, state: {},
};

function answers(method: string, params: Record<string, unknown>): unknown {
  switch (method) {
    case "agents.list":
      return {
        agents: [
          { id: "main", name: "Mai", identity: { name: "Mai" }, executionKind: "embedded" },
          { id: "coder", name: "Coder", identity: { name: "Coder" }, executionKind: "acp", harness: HARNESS },
        ],
        defaultId: "main",
      };
    case "project.members.list":
      return { entityIds: ["main", "coder"], linkedEntityIds: ["main", "coder"] };
    case "agent.harness.get":
      return {
        choices: {
          harnesses: ["claude"], readOnly: {}, mcpServers: [], machines: [], mayChange: ["folder"],
          models: { models: MODELS.map((m) => `${m.provider}/${m.id}`) }, routingProfiles: [],
        },
      };
    case "onboard.status":
      return {
        hasCredentials: true, accountOrder: {},
        providers: [{ id: "anthropic:claude", provider: "anthropic", source: "profile", type: "oauth", accountKind: "subscription", routable: true }],
      };
    case "models.list":
      return { models: MODELS, routers: [] };
    case "models.get":
      return { model: MODELS.find((m) => m.provider === params.provider && m.id === params.id) ?? null };
    case "routing.test":
      return {
        route: { primary: { provider: "anthropic", model: "claude-opus-5" } },
        effort: [{ model: "anthropic/claude-opus-5", level: "medium", source: "model-default" }],
        chosenBy: null,
      };
    case "sessions.patch":
      return { entry: { providerOverride: "anthropic", modelOverride: "claude-haiku-5" } };
    case "cron.list":
      return { jobs: [TASK], total: 1, hasMore: false, summary: null };
    case "cron.runs":
      return { entries: [], total: 0, hasMore: false };
    case "cron.status":
      return { enabled: true, jobs: 1, timezone: "Europe/Malta" };
    default:
      return chatAnswers(method, params);
  }
}

async function openPage(page: Page, path: string) {
  await fakeInboxGateway(page, answers).install();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(path);
}

const picker = (page: Page) => page.getByLabel("Close model picker");
const use = (page: Page, name: string) => page.getByRole("button", { name: new RegExp(`^Use ${name}`) });
const bodyStyle = (page: Page) => page.evaluate(() => document.body.style.pointerEvents);

/** Presses where the control is, as a person does: a locator's click would wait for it to take presses. */
async function pressAt(page: Page, control: Locator) {
  await control.scrollIntoViewIfNeeded();
  const box = (await control.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}

/** The picker's info window opens over the picker and closes on its own button. */
async function lookAtInfo(page: Page) {
  await pressAt(page, page.getByRole("button", { name: "Claude Haiku 5 details" }));
  const close = page.getByLabel("Close model information");
  await expect(close).toBeVisible();
  await pressAt(page, close);
  await expect(close).toHaveCount(0);
  await expect(picker(page)).toBeVisible();
}

/** The page under the pointer scrolls. In a low window, so that every page here is taller than its room. */
async function expectScrolls(page: Page) {
  await page.setViewportSize({ width: 1440, height: 420 });
  const point = { x: 900, y: 200 };
  const scrolled = () => page.evaluate(({ x, y }) => {
    for (let el = document.elementFromPoint(x, y); el; el = el.parentElement) {
      if (/auto|scroll/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 20) return el.scrollTop;
    }
    return null;
  }, point);
  await page.waitForTimeout(300);
  const before = await scrolled();
  expect(before, "something that scrolls is under the pointer").not.toBeNull();
  await page.mouse.move(point.x, point.y);
  await page.mouse.wheel(0, before! > 0 ? -200 : 200);
  await expect.poll(scrolled, { message: "the wheel scrolls the page" }).not.toBe(before);
  await page.setViewportSize({ width: 1440, height: 900 });
}

test.describe("the model picker leaves the page usable", () => {
  test.setTimeout(120_000);

  test("over the scheduled-task form", async ({ page }) => {
    await openPage(page, "/cron");
    const actions = page.getByRole("button", { name: `Actions for ${TASK.name}` });
    await actions.click({ timeout: 60_000 });
    await page.getByRole("menuitem", { name: "Edit" }).click();
    const sheet = page.getByRole("dialog", { name: "Edit scheduled job" });
    const none = sheet.getByRole("button", { name: "Select model" });
    const chosen = sheet.getByRole("button", { name: "claude-opus-5" });

    // Info, close, pick, then clear.
    await none.click();
    await lookAtInfo(page);
    await pressAt(page, picker(page));
    await expect(picker(page)).toHaveCount(0);
    await expect(sheet).toBeVisible();
    await pressAt(page, none);
    await pressAt(page, use(page, "Claude Opus 5"));
    await expect(picker(page)).toHaveCount(0);
    await pressAt(page, chosen);
    await pressAt(page, page.getByRole("button", { name: /^Clear Claude Opus 5/ }));
    await expect(picker(page)).toHaveCount(0);
    await expect(none).toBeVisible();
    // The form is still a modal layer: the page behind it stays switched off.
    expect(await bodyStyle(page)).toBe("none");

    await sheet.getByRole("button", { name: "Close", exact: true }).click();
    await expect(sheet).toHaveCount(0);
    expect(await bodyStyle(page)).not.toBe("none");
    await pressAt(page, actions);
    await expect(page.getByRole("menuitem", { name: "Edit" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expectScrolls(page);
  });

  // Escape reaches the form's sheet before the picker, so the form goes with its picker still open.
  test("over the scheduled-task form, Escape with the picker open", async ({ page }) => {
    await openPage(page, "/cron");
    const actions = page.getByRole("button", { name: `Actions for ${TASK.name}` });
    await actions.click({ timeout: 60_000 });
    await page.getByRole("menuitem", { name: "Edit" }).click();
    const sheet = page.getByRole("dialog", { name: "Edit scheduled job" });
    await sheet.getByRole("button", { name: "Select model" }).click();
    await expect(picker(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(picker(page)).toHaveCount(0);
    await page.waitForTimeout(600);
    if (await sheet.count()) await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    expect.soft(await bodyStyle(page), "the body's own pointer-events").not.toBe("none");
    await pressAt(page, actions);
    await expect(page.getByRole("menuitem", { name: "Edit" })).toBeVisible();
  });

  for (const place of [
    { name: "in an agent's routing editor", path: "/agents/main/settings/models", section: '[data-testid="agent-models"]' },
    { name: "on a harness agent's model page", path: "/agents/coder/settings/models", section: '[data-harness-part="model"]' },
  ]) {
    test(place.name, async ({ page }) => {
      await openPage(page, place.path);
      const add = page.locator(place.section).getByRole("button", { name: /add model/i });
      await add.click({ timeout: 60_000 });
      await lookAtInfo(page);
      await pressAt(page, picker(page));
      await expect(picker(page)).toHaveCount(0);
      await pressAt(page, add);
      await pressAt(page, use(page, "Claude Opus 5"));
      await expect(picker(page)).toHaveCount(0);
      expect(await bodyStyle(page)).not.toBe("none");
      await pressAt(page, add);
      await expect(picker(page)).toBeVisible();
      await pressAt(page, picker(page));
      await expect(picker(page)).toHaveCount(0);
      await expectScrolls(page);
    });
  }

  test("in a chat", async ({ page }) => {
    await openPage(page, `/chat/agent/main/aa/${OPEN_CHAT.id}`);
    await expect(page.getByText("Line 40.").first()).toBeVisible({ timeout: 60_000 });
    const trigger = page.locator('[data-composer-model-trigger][aria-busy="false"]');
    const dialog = page.getByRole("dialog", { name: "Choose a model" });
    await trigger.click();
    await dialog.getByRole("button", { name: "Show details for Claude Haiku 5" }).click();
    await dialog.getByRole("button", { name: "All details" }).click();
    const closeInfo = page.getByLabel("Close model information");
    await expect(closeInfo).toBeVisible();
    await pressAt(page, closeInfo);
    await expect(closeInfo).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(await bodyStyle(page)).not.toBe("none");

    await pressAt(page, trigger);
    await dialog.locator('[data-model-row="anthropic/claude-haiku-5"] [data-picker-item]').dblclick();
    await expect(dialog).toHaveCount(0);
    expect(await bodyStyle(page)).not.toBe("none");
    await expectScrolls(page);
  });
});
