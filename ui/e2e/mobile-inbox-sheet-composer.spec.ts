import { expect, test, type Page } from "@playwright/test";
import { fakeInboxGateway, pressLandsOn } from "./inbox-undo-toast-gateway";

/**
 * On a phone, an Inbox entry opened in the tray's sheet shows its message box without scrolling, as the page form
 * does, and only the entry's content scrolls while the Status rows wait for the list to return. Holds for a long and
 * a short entry, before and after a reply. Set SHOTS_DIR to keep pictures of each step.
 */

const SHOTS = process.env.SHOTS_DIR ?? "";
const PROJECT = "00000000-0000-0000-0000-000000000000";
const LONG_ENTRY = { id: "req-long", question: "Review the full migration checklist before tonight's cut?" };
const SHORT_ENTRY = { id: "req-short", question: "Keep the shorter retention window?" };
const LONG_BODY = Array.from(
  { length: 12 },
  (_, i) => `Paragraph ${i + 1}: confirm the backup checksum, verify the replica lag stays under one second, and check that every queued worker drains cleanly.`,
).join("\n\n");

async function shot(page: Page, name: string) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

function makeGateway(page: Page) {
  const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const shortMessages: Array<Record<string, unknown>> = [];
  const longMessages: Array<Record<string, unknown>> = [
    { id: "m-o1", role: "operator", at: at(6), parts: [{ type: "text", text: "Does this touch the archive replicas too?" }] },
    { id: "m-a1", role: "agent", at: at(5), parts: [{ type: "text", text: "Only the primary and the warm standby; the archive stays read-only." }] },
    { id: "m-o2", role: "operator", at: at(4), parts: [{ type: "text", text: "Good. Show me the rollback line as well." }] },
    { id: "m-a2", role: "agent", at: at(3), parts: [{ type: "text", text: "Rollback restores the previous snapshot in under thirty seconds with no schema downgrade." }] },
  ];
  const makeRequest = (entry: typeof LONG_ENTRY, minutes: number) => ({
    id: entry.id,
    question: entry.question,
    status: "pending",
    inboxKind: "question",
    expectReply: true,
    options: ["Approve", "Change something"],
    tags: ["kind:question"],
    source: { kind: "agent", agentId: "main", displayName: "Assistant", sessionKey: "agent:main:main" },
    replyTo: "agent:main:main",
    projectId: PROJECT,
    createdAt: at(minutes),
    updatedAt: at(minutes),
    revision: 1,
  });
  const rows = () => [makeRequest(LONG_ENTRY, 5), makeRequest(SHORT_ENTRY, 9)];
  return fakeInboxGateway(page, (method, params) => {
    switch (method) {
      case "ui.prefs.get":
        return { prefs: { "shell.corner": { items: ["providers", "notes"] } } };
      case "operator.inboxList":
      case "operator.inboxListAll": {
        const list = params.view !== "history" && params.recipient !== "others" ? rows() : [];
        return { requests: list, hasMore: false, nextCursor: null, counts: { total: list.length, unread: 0 } };
      }
      case "operator.listRequests":
        return { requests: params.status === "pending" ? rows() : [] };
      case "operator.inboxThread":
      case "operator.inboxThreadAll": {
        const isShort = String(params.id ?? "") === SHORT_ENTRY.id;
        const entry = isShort ? SHORT_ENTRY : LONG_ENTRY;
        return {
          id: entry.id,
          revision: 1,
          unread: false,
          body: { markdown: isShort ? "Seven days instead of thirty." : LONG_BODY },
          messages: isShort ? shortMessages : longMessages,
          replyTarget: { agentId: "main", agentName: "Assistant", live: true },
          request: makeRequest(entry, isShort ? 9 : 5),
        };
      }
      case "operator.replyToRequest": {
        const target = String(params.requestId) === SHORT_ENTRY.id ? shortMessages : longMessages;
        const replyAt = new Date().toISOString();
        target.push({ id: String(params.idempotencyKey), role: "operator", at: replyAt, parts: [{ type: "text", text: String(params.message ?? "") }] });
        const entry = String(params.requestId) === SHORT_ENTRY.id ? SHORT_ENTRY : LONG_ENTRY;
        return {
          ok: true,
          requestId: entry.id,
          runId: "run-sheet-reply",
          userMessageId: params.idempotencyKey,
          sessionKey: "agent:main:main",
          replyTurnAt: replyAt,
          request: makeRequest(entry, 1),
        };
      }
      case "sessions.active":
        return { ts: Date.now(), runs: [] };
      default:
        return undefined;
    }
  });
}

async function assertComposerInView(page: Page) {
  const sheet = page.locator("[data-bell-sheet]");
  const composerArea = sheet.locator("[data-thread-composer-area]");
  const textarea = composerArea.locator("textarea").first();
  await expect(textarea).toBeVisible({ timeout: 30_000 });
  const sheetBox = await sheet.boundingBox();
  const composerBox = await textarea.boundingBox();
  const viewport = page.viewportSize()!;
  expect(sheetBox).not.toBeNull();
  expect(composerBox).not.toBeNull();
  expect(composerBox!.y).toBeGreaterThanOrEqual(sheetBox!.y);
  expect(composerBox!.y + composerBox!.height).toBeLessThanOrEqual(viewport.height);
  expect(composerBox!.y + composerBox!.height).toBeLessThanOrEqual(sheetBox!.y + sheetBox!.height + 1);
  const landed = await pressLandsOn(page, '[data-bell-sheet] [data-thread-composer-area] textarea');
  expect(landed.inside, `a press at the composer lands on ${landed.hit}`).toBe(true);
  return composerBox!;
}

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

test("phone Inbox sheet keeps the message box in view for long and short entries, before and after a reply", async ({ page }) => {
  test.setTimeout(120_000);
  const gateway = makeGateway(page);
  await gateway.install();
  await page.goto("/");

  await page.locator("[data-inbox-tray]").first().click({ timeout: 60_000 });
  const sheet = page.locator("[data-bell-sheet]");
  await expect(sheet).toBeVisible();
  await expect(sheet.locator('[data-bell-sheet-body="scroll"]')).toBeVisible();
  await expect(sheet.locator("[data-bell-sheet-status]")).toBeVisible();

  // Long entry with replies: composer sits in view without scrolling; only the entry viewport scrolls.
  await sheet.getByText(LONG_ENTRY.question).first().click();
  await expect(sheet.getByTestId("inbox-entry-view")).toBeVisible();
  await expect(sheet.locator("[data-bell-sheet-status]")).toHaveCount(0);
  await expect(sheet.locator('[data-bell-sheet-body="bounded"]')).toBeVisible();
  const longComposerBeforeScroll = await assertComposerInView(page);
  await shot(page, "phone-sheet-long-entry");

  const scrollMetrics = await page.evaluate(() => {
    const body = document.querySelector<HTMLElement>('[data-bell-sheet-body="bounded"]');
    const viewport = document.querySelector<HTMLElement>('[data-bell-sheet] [data-chat-transcript-region] .overflow-y-auto');
    if (!body || !viewport) return null;
    const before = viewport.scrollTop;
    viewport.scrollTop = before > 0 ? Math.max(0, before - 240) : 240;
    return {
      bodyOverflows: body.scrollHeight > body.clientHeight + 1,
      viewportScrollable: viewport.scrollHeight > viewport.clientHeight + 1,
      scrolled: viewport.scrollTop !== before,
    };
  });
  expect(scrollMetrics).toEqual({ bodyOverflows: false, viewportScrollable: true, scrolled: true });
  const longComposerAfterScroll = await assertComposerInView(page);
  expect(Math.abs(longComposerAfterScroll.y - longComposerBeforeScroll.y)).toBeLessThanOrEqual(1);

  // Back to the list: the one-scroll list and Status rows return.
  await sheet.getByRole("button", { name: "Back to the Inbox" }).click();
  await expect(sheet.locator('[data-bell-sheet-body="scroll"]')).toBeVisible();
  await expect(sheet.locator("[data-bell-sheet-status]")).toBeVisible();

  // Short entry before any reply, then after a reply: composer stays in view both times.
  await sheet.getByText(SHORT_ENTRY.question).first().click();
  await expect(sheet.getByTestId("inbox-entry-view")).toBeVisible();
  await expect(sheet.locator("[data-bell-sheet-status]")).toHaveCount(0);
  await assertComposerInView(page);
  await shot(page, "phone-sheet-short-before");

  const textarea = sheet.locator("[data-thread-composer-area] textarea").first();
  await textarea.click();
  await page.keyboard.type("Seven days is fine.", { delay: 20 });
  await page.keyboard.press("Enter");
  await expect(sheet.getByText("Seven days is fine.")).toBeVisible({ timeout: 5_000 });
  await assertComposerInView(page);
  await shot(page, "phone-sheet-short-after");
});
