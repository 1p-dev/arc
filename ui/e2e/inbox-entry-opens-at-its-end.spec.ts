import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page, type TestInfo, type WebSocketRoute } from "@playwright/test";

/**
 * Every Inbox entry opens at its end like a regular chat (with or without replies, on the page, in the desktop panel
 * and in the phone sheet):
 * 1. a long entry with several replies opens with its last reply in view;
 * 2. a long entry without replies opens with its choices and reply box in view, and stays there when its text and a
 *    picture arrive 1 s after opening;
 * 3. a short entry does not scroll and stands at the top;
 * 4. once scrolled up by hand, a new reply leaves the reader's view where it was;
 * 5. returning to a scrolled list keeps the list's scroll position.
 *
 * The gateway socket is answered in the browser (page.routeWebSocket); it runs on the dev server, no build or runtime.
 */

const WS = "ws://127.0.0.1:18789/";
const PROJECT = "00000000-0000-0000-0000-000000000000";
const SHOTS_DIR = process.env.SHOTS_DIR ?? "";
const DIAGRAM_URL = "https://inbox-e2e.test/diagram.svg";
const DIAGRAM_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">
  <rect width="640" height="360" rx="16" fill="#e2e8f0" />
  <rect x="36" y="40" width="568" height="280" rx="12" fill="#f8fafc" stroke="#94a3b8" stroke-width="2" />
  <rect x="72" y="88" width="160" height="72" rx="10" fill="#cbd5e1" />
  <rect x="408" y="88" width="160" height="72" rx="10" fill="#cbd5e1" />
  <rect x="192" y="212" width="256" height="68" rx="10" fill="#94a3b8" />
  <text x="320" y="252" text-anchor="middle" font-family="sans-serif" font-size="18" fill="#0f172a">Release rollout stages</text>
</svg>`;

const METHODS = readFileSync(fileURLToPath(new URL("../../docs/technical/reference/rpc-methods.md", import.meta.url)), "utf8")
  .match(/`[a-z_]+\.[a-zA-Z_.]+`/g)!
  .map((m) => m.slice(1, -1));

const LONG_REPLIES_ID = "req-long-replies";
const LONG_NO_REPLIES_ID = "req-long-no-replies";
const LONG_DELAYED_ID = "req-long-delayed";
const SHORT_ID = "req-short";
const LONG_UPDATED_ID = "req-long-updated";
const SETTLED_REPLIES_ID = "req-settled-replies";

const LAST_REPLY_TEXT = "Final check passed: every replica is caught up and ready for tonight.";
const LATE_REPLY_TEXT = "Late update: the deployment window is confirmed for 18:15.";
const SETTLED_LAST_REPLY_TEXT = "Approved and logged; the rollout completed cleanly.";

const LONG_BODY = Array.from(
  { length: 14 },
  (_, i) =>
    `Paragraph ${i + 1}: confirm the backup checksum, verify the replica lag stays under one second, check that every queued worker drains cleanly, and review the rollback notes before the switch.`,
).join("\n\n");

const EARLIER_BODY = Array.from(
  { length: 6 },
  (_, i) => `Earlier revision paragraph ${i + 1}: initial draft notes kept for comparison before the updated checklist arrived.`,
).join("\n\n");

const DELAYED_BODY_WITH_PICTURE = `${LONG_BODY}\n\n![Rollout diagram](${DIAGRAM_URL})\n\nConfirm the stage timing shown in the diagram before approving.`;

type Theme = "light" | "dark";

type EntrySpec = {
  id: string;
  question: string;
  body: string;
  messages: Array<Record<string, unknown>>;
  revision: number;
  minutesAgo: number;
  status?: "pending" | "answered";
  answer?: string;
  answeredMinutesAgo?: number;
  revisions?: Array<Record<string, unknown>>;
};

async function saveShot(page: Page, testInfo: TestInfo, name: string) {
  await page.screenshot({ path: testInfo.outputPath(`${name}.png`) });
  if (SHOTS_DIR) {
    mkdirSync(SHOTS_DIR, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS_DIR, `${name}.png`) });
  }
}

function createFakeGateway(page: Page, theme: Theme = "light") {
  const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  let socket: WebSocketRoute | null = null;
  let seq = 0;

  const entries = new Map<string, EntrySpec>();
  const addEntry = (spec: EntrySpec) => entries.set(spec.id, spec);

  addEntry({
    id: LONG_REPLIES_ID,
    question: "Approve the full migration checklist before tonight's cut?",
    body: LONG_BODY,
    revision: 1,
    minutesAgo: 2,
    messages: [
      { id: "m-o1", role: "operator", at: at(10), parts: [{ type: "text", text: "Does this touch the archive replicas too?" }] },
      { id: "m-a1", role: "agent", at: at(9), parts: [{ type: "text", text: "Only the primary and the warm standby; the archive stays read-only throughout the cut." }] },
      { id: "m-o2", role: "operator", at: at(8), parts: [{ type: "text", text: "Show me the rollback timing and confirm no schema downgrade is needed." }] },
      { id: "m-a2", role: "agent", at: at(7), parts: [{ type: "text", text: "Rollback restores the prior snapshot in under thirty seconds with no schema downgrade." }] },
      { id: "m-o3", role: "operator", at: at(6), parts: [{ type: "text", text: "And what about in-flight background workers?" }] },
      { id: "m-a3", role: "agent", at: at(5), parts: [{ type: "text", text: LAST_REPLY_TEXT }] },
    ],
  });

  addEntry({
    id: LONG_NO_REPLIES_ID,
    question: "Confirm the long release checklist without replies yet?",
    body: LONG_BODY,
    revision: 1,
    minutesAgo: 4,
    messages: [],
  });

  addEntry({
    id: LONG_DELAYED_ID,
    question: "Review the rollout notes that finish drawing after opening?",
    body: "Preparing the rollout summary.",
    revision: 1,
    minutesAgo: 6,
    messages: [],
  });

  addEntry({
    id: SHORT_ID,
    question: "Keep the shorter retention window?",
    body: "Seven days instead of thirty.",
    revision: 1,
    minutesAgo: 8,
    messages: [],
  });

  addEntry({
    id: LONG_UPDATED_ID,
    question: "Review the revised release checklist without replies?",
    body: LONG_BODY,
    revision: 2,
    minutesAgo: 9,
    messages: [],
    revisions: [
      {
        revision: 1,
        updatedAt: at(45),
        question: "Review the revised release checklist without replies?",
        body: { markdown: EARLIER_BODY },
      },
    ],
  });

  addEntry({
    id: SETTLED_REPLIES_ID,
    question: "Approve the database cutover plan?",
    body: LONG_BODY,
    revision: 1,
    minutesAgo: 30,
    status: "answered",
    answer: "Approve",
    answeredMinutesAgo: 3,
    messages: [
      { id: "sm-o1", role: "operator", at: at(20), parts: [{ type: "text", text: "Confirm the fallback replica is warmed up." }] },
      { id: "sm-a1", role: "agent", at: at(18), parts: [{ type: "text", text: "Warm standby is caught up with zero lag." }] },
      { id: "sm-o2", role: "operator", at: at(15), parts: [{ type: "text", text: "Are write locks bounded during the swap?" }] },
      { id: "sm-a2", role: "agent", at: at(12), parts: [{ type: "text", text: "Yes, under 400 ms on the primary." }] },
      { id: "sm-o3", role: "operator", at: at(8), parts: [{ type: "text", text: "Proceed and post the final status here." }] },
      { id: "sm-a3", role: "agent", at: at(4), parts: [{ type: "text", text: SETTLED_LAST_REPLY_TEXT }] },
    ],
  });

  // Enough rows so the Inbox list overflows vertically on desktop and phone for the list-scroll test.
  for (let i = 1; i <= 18; i += 1) {
    addEntry({
      id: `req-list-${String(i).padStart(2, "0")}`,
      question: `Queued checklist item ${i}: confirm staging environment settings?`,
      body: LONG_BODY,
      revision: 1,
      minutesAgo: 10 + i,
      messages: [
        { id: `lm-${i}-1`, role: "operator", at: at(10 + i), parts: [{ type: "text", text: `Checking item ${i}.` }] },
        { id: `lm-${i}-2`, role: "agent", at: at(9 + i), parts: [{ type: "text", text: `Item ${i} is ready for approval.` }] },
      ],
    });
  }

  const requestOf = (spec: EntrySpec) => ({
    id: spec.id,
    question: spec.question,
    status: spec.status ?? "pending",
    ...(spec.answer ? { answer: spec.answer } : {}),
    ...(spec.answeredMinutesAgo !== undefined ? { answeredAt: at(spec.answeredMinutesAgo) } : {}),
    ...(spec.revisions ? { revisions: spec.revisions } : {}),
    inboxKind: "question",
    expectReply: true,
    options: ["Approve", "Hold"],
    recommendation: "Approve",
    optionDetails: [
      { label: "Approve", effect: "Proceed with the rollout tonight" },
      { label: "Hold", effect: "Keep it queued until you confirm" },
    ],
    tags: ["kind:question"],
    source: { kind: "agent", agentId: "main", displayName: "Assistant", sessionKey: "agent:main:main" },
    replyTo: "agent:main:main",
    projectId: PROJECT,
    createdAt: at(spec.minutesAgo),
    updatedAt: at(spec.minutesAgo),
    revision: spec.revision,
  });

  const allRequests = () => [...entries.values()].filter((e) => (e.status ?? "pending") === "pending").map(requestOf);
  const historyRequests = () => [...entries.values()].filter((e) => e.status === "answered").map(requestOf);

  const threadOf = (id: string) => {
    const spec = entries.get(id) ?? entries.get(LONG_REPLIES_ID)!;
    return {
      id: spec.id,
      revision: spec.revision,
      unread: false,
      body: { markdown: spec.body },
      messages: spec.messages,
      replyTarget: { agentId: "main", agentName: "Assistant", live: true },
      request: requestOf(spec),
    };
  };

  const answer = (method: string, params: Record<string, unknown>): unknown => {
    switch (method) {
      case "onboard.status":
        return { hasCredentials: true, providers: [], accountOrder: {} };
      case "onboarding.status":
        return { onboarded: true };
      case "operator.inboxList":
      case "operator.inboxListAll": {
        const rows =
          params.recipient === "others"
            ? []
            : params.view === "history"
              ? historyRequests()
              : allRequests();
        return { requests: rows, hasMore: false, nextCursor: null, counts: { total: rows.length, unread: 0 } };
      }
      case "operator.inboxThread":
      case "operator.inboxThreadAll":
        return threadOf(String(params.id ?? ""));
      case "operator.listRequests":
        return { requests: params.status === "pending" ? allRequests() : [] };
      case "operator.markNoticesRead":
        return { ok: true, marked: 0, skipped: [] };
      case "agents.list":
        return { agents: [{ id: "main", name: "Assistant", identity: { name: "Assistant" } }], defaultId: "main" };
      case "agents.profiles":
        return { profiles: [] };
      case "agent-tags.bulk":
        return { agentTags: {} };
      case "agent.sandbox.list":
        return { sandboxed: [] };
      case "project.list":
        return { projects: [{ id: PROJECT, name: "Workspace" }], pinnedProjectIds: [] };
      case "project.members.list":
        return { entityIds: ["main"], linkedEntityIds: ["main"] };
      case "contacts.operator.get":
        return { identity: { contactId: "contact-operator", handle: "operator", displayName: "Operator", name: "Operator", description: "Operator" } };
      case "site.settings.get":
        return { settings: { siteName: "Arc", siteDescription: "AI agent orchestration platform" } };
      case "sidebar.chats.list":
        return { sessions: [], nextCursor: null, folderStats: [], folderPages: [] };
      case "session_index.list":
        return { sessions: [], total: 0 };
      case "trash.count":
        return { count: 0 };
      case "providers.health":
        return { updatedAt: Date.now(), issues: [] };
      case "permission.request.list":
        return { requests: [] };
      case "ui.prefs.get":
        return { prefs: { "shell.corner": { items: ["providers", "notes"] } } };
      case "flow.runs.list":
        return { runs: [], total: 0 };
      case "shares.requests.list":
        return { ok: true, requests: [] };
      case "config.get":
        return { config: {} };
      case "routing.get":
        return { table: {} };
      case "models.purposes":
        return { revision: 1, purposes: {} };
      case "sessions.active":
        return { ts: Date.now(), runs: [] };
      default:
        return {};
    }
  };

  const push = (event: string, payload: unknown) => {
    socket?.send(JSON.stringify({ type: "event", event, payload, seq: ++seq }));
  };

  return {
    async install() {
      await page.route(DIAGRAM_URL, async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "image/svg+xml",
          body: DIAGRAM_SVG,
        });
      });
      await page.routeWebSocket(WS, (ws) => {
        socket = ws;
        ws.send(JSON.stringify({ type: "event", event: "connect.challenge", payload: { nonce: `nonce-${Date.now()}` } }));
        ws.onMessage((raw) => {
          const frame = JSON.parse(String(raw)) as { type: string; id: string; method: string; params?: Record<string, unknown> };
          if (frame.type !== "req") return;
          if (frame.method === "connect") {
            ws.send(
              JSON.stringify({
                type: "res",
                id: frame.id,
                ok: true,
                payload: {
                  type: "hello-ok",
                  protocol: 3,
                  server: { version: "4.2.5", host: "test", connId: "c-1", commit: "0000000000" },
                  features: { methods: METHODS, events: [] },
                  snapshot: { presence: [], health: {}, stateVersion: { presence: 0, health: 0 }, uptimeMs: 1000 },
                  policy: { maxPayload: 26214400, tickIntervalMs: 30000 },
                  auth: {
                    role: "operator",
                    scopes: ["operator.admin", "operator.read", "operator.write", "operator.approvals", "operator.pairing"],
                  },
                },
              }),
            );
            return;
          }
          ws.send(JSON.stringify({ type: "res", id: frame.id, ok: true, payload: answer(frame.method, frame.params ?? {}) }));
        });
      });
      await page.addInitScript(
        ({ url, scheme }) => {
          window.localStorage.setItem(
            "oc:gateway",
            JSON.stringify({ url, token: "test-token", sessionKey: "agent:main:main", language: "English", sidecarUrl: "", sidecarToken: "" }),
          );
          window.localStorage.setItem("player-one:home-announcement:v1-beta-community:dismissed", "1");
          window.localStorage.setItem("aa-theme", scheme);
        },
        { url: WS, scheme: theme },
      );
    },
    deliverDelayedCard() {
      const spec = entries.get(LONG_DELAYED_ID)!;
      spec.body = DELAYED_BODY_WITH_PICTURE;
      spec.revision += 1;
      push("arc.changed", { reason: "question", what: "request", id: LONG_DELAYED_ID });
    },
    appendReply(entryId: string, text: string) {
      const spec = entries.get(entryId)!;
      spec.messages.push({
        id: `m-late-${spec.messages.length + 1}`,
        role: "agent",
        at: new Date().toISOString(),
        parts: [{ type: "text", text }],
      });
      spec.revision += 1;
      push("arc.changed", { reason: "question", what: "session", id: entryId });
    },
  };
}

async function openInboxPanel(page: Page) {
  await page.waitForSelector("[data-shell-corner-root]", { timeout: 60_000 });
  await page.evaluate(async () => {
    const modPath = "/src/lib/inbox/inbox-open.ts";
    const { openInbox } = (await import(/* @vite-ignore */ modPath)) as { openInbox: () => void };
    openInbox();
  });
}

async function readViewportMetrics(page: Page, scopeSelector: string) {
  return page.evaluate((scope) => {
    const root = document.querySelector(scope);
    const viewport = root?.querySelector<HTMLElement>("[data-chat-transcript-region] .overflow-y-auto");
    if (!viewport) return null;
    const rect = viewport.getBoundingClientRect();
    const style = getComputedStyle(viewport);
    const content = viewport.querySelector<HTMLElement>("[data-thread-spacer]")?.previousElementSibling as HTMLElement | null;
    return {
      visible: style.visibility !== "hidden" && Number(style.opacity) > 0.5,
      revealed: Boolean(content?.className.includes("chat-thread-reveal")),
      scrollTop: viewport.scrollTop,
      scrollHeight: viewport.scrollHeight,
      clientHeight: viewport.clientHeight,
      gap: viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight,
      rect: { y: rect.top, bottom: rect.bottom, height: rect.height },
    };
  }, scopeSelector);
}

async function waitForEntryAtEnd(page: Page, scopeSelector: string) {
  const entryView =
    scopeSelector === '[data-testid="inbox-entry-view"]'
      ? page.locator(scopeSelector)
      : page.locator(`${scopeSelector} [data-testid="inbox-entry-view"]`);
  await expect(entryView).toBeVisible({ timeout: 60_000 });
  await expect
    .poll(
      async () => {
        const m = await readViewportMetrics(page, scopeSelector);
        if (!m || !m.visible || !m.revealed) return null;
        return m.scrollTop > 0 && m.gap <= 2;
      },
      { timeout: 15_000 },
    )
    .toBe(true);
  const metrics = await readViewportMetrics(page, scopeSelector);
  expect(metrics).not.toBeNull();
  return metrics!;
}

async function expectElementInViewport(page: Page, scopeSelector: string, selector: string) {
  const vp = await readViewportMetrics(page, scopeSelector);
  expect(vp).not.toBeNull();
  const loc = page.locator(`${scopeSelector} ${selector}`).first();
  await expect(loc).toBeVisible({ timeout: 15_000 });
  const box = await loc.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.y).toBeGreaterThanOrEqual(vp!.rect.y - 2);
  expect(box!.y + box!.height).toBeLessThanOrEqual(vp!.rect.bottom + 2);
}

async function expectComposerInView(page: Page, scopeSelector: string) {
  const textarea = page.locator(`${scopeSelector} [data-thread-composer-area] textarea`).first();
  await expect(textarea).toBeVisible({ timeout: 15_000 });
  const box = await textarea.boundingBox();
  const view = page.viewportSize()!;
  expect(box).not.toBeNull();
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.y + box!.height).toBeLessThanOrEqual(view.height + 1);
}

async function expectThemeApplied(page: Page, theme: Theme) {
  await expect(page.locator("html")).toHaveClass(theme === "dark" ? /\bdark\b/ : /^((?!\bdark\b).)*$/);
}

// --- Desktop (1280x800): page & panel ---------------------------------------------------------------------------

test.describe("Inbox entry opens at its end (desktop 1280x800)", () => {
  test.use({ viewport: { width: 1280, height: 800 } });
  test.setTimeout(120_000);

  for (const theme of ["light", "dark"] as const) {
    test(`1. long entry with replies opens with the last reply in view on the page (${theme})`, async ({ page }, testInfo) => {
      const gateway = createFakeGateway(page, theme);
      await gateway.install();
      await page.goto(`/inbox/${LONG_REPLIES_ID}`);
      await expectThemeApplied(page, theme);
      await waitForEntryAtEnd(page, '[data-testid="inbox-entry-view"]');
      await expect(page.getByText(LAST_REPLY_TEXT)).toBeVisible();
      const vp = (await readViewportMetrics(page, '[data-testid="inbox-entry-view"]'))!;
      const lastReplyBox = await page.getByText(LAST_REPLY_TEXT).boundingBox();
      expect(lastReplyBox).not.toBeNull();
      expect(lastReplyBox!.y).toBeGreaterThanOrEqual(vp.rect.y - 2);
      expect(lastReplyBox!.y + lastReplyBox!.height).toBeLessThanOrEqual(vp.rect.bottom + 2);
      await expectComposerInView(page, '[data-testid="inbox-entry-view"]');
      await saveShot(page, testInfo, `page-desktop-1-long-replies-${theme}`);
    });

    test(`2. long entry without replies opens on choices and reply box, including delayed text and picture on the page (${theme})`, async ({ page }, testInfo) => {
      const gateway = createFakeGateway(page, theme);
      await gateway.install();
      await page.goto(`/inbox/${LONG_NO_REPLIES_ID}`);
      await expectThemeApplied(page, theme);
      await waitForEntryAtEnd(page, '[data-testid="inbox-entry-view"]');
      await expectElementInViewport(page, '[data-testid="inbox-entry-view"]', '[data-testid="inbox-entry-choices"]');
      await expectComposerInView(page, '[data-testid="inbox-entry-view"]');
      await saveShot(page, testInfo, `page-desktop-2-long-no-replies-${theme}`);

      // Delayed text and picture arriving 1 s after opening.
      await page.goto(`/inbox/${LONG_DELAYED_ID}`);
      await expect(page.getByText("Preparing the rollout summary.")).toBeVisible({ timeout: 30_000 });
      await page.waitForTimeout(1_000);
      gateway.deliverDelayedCard();
      await expect(page.getByText("Confirm the stage timing shown in the diagram before approving.")).toBeVisible({ timeout: 15_000 });
      await expect
        .poll(
          () =>
            page.evaluate(() => {
              const img = document.querySelector<HTMLImageElement>('[data-testid="inbox-entry-body"] img');
              return Boolean(img && img.complete && img.naturalHeight > 0);
            }),
          { timeout: 15_000 },
        )
        .toBe(true);
      await waitForEntryAtEnd(page, '[data-testid="inbox-entry-view"]');
      await expectElementInViewport(page, '[data-testid="inbox-entry-view"]', '[data-testid="inbox-entry-choices"]');
      await expectComposerInView(page, '[data-testid="inbox-entry-view"]');
      if (theme === "light") await saveShot(page, testInfo, "page-desktop-2-delayed-light");
    });

    test(`1 & 2 in the desktop panel (${theme})`, async ({ page }, testInfo) => {
      const gateway = createFakeGateway(page, theme);
      await gateway.install();
      await page.goto("/");
      await expectThemeApplied(page, theme);
      await openInboxPanel(page);
      const panel = page.locator("[data-inbox-panel]");
      await expect(panel).toBeVisible({ timeout: 30_000 });

      await panel.getByText("Approve the full migration checklist before tonight's cut?").first().click();
      await waitForEntryAtEnd(page, "[data-inbox-panel]");
      const vp = (await readViewportMetrics(page, "[data-inbox-panel]"))!;
      const lastReplyBox = await panel.getByText(LAST_REPLY_TEXT).boundingBox();
      expect(lastReplyBox).not.toBeNull();
      expect(lastReplyBox!.y).toBeGreaterThanOrEqual(vp.rect.y - 2);
      expect(lastReplyBox!.y + lastReplyBox!.height).toBeLessThanOrEqual(vp.rect.bottom + 2);
      await expectComposerInView(page, "[data-inbox-panel]");
      await saveShot(page, testInfo, `panel-desktop-1-long-replies-${theme}`);

      await panel.getByRole("button", { name: "Back to the Inbox" }).click();
      await panel.getByText("Confirm the long release checklist without replies yet?").first().click();
      await waitForEntryAtEnd(page, "[data-inbox-panel]");
      await expectElementInViewport(page, "[data-inbox-panel]", '[data-testid="inbox-entry-choices"]');
      await expectComposerInView(page, "[data-inbox-panel]");
      await saveShot(page, testInfo, `panel-desktop-2-long-no-replies-${theme}`);

      // Delayed text and picture 1 s after opening in the panel too.
      if (theme === "light") {
        await panel.getByRole("button", { name: "Back to the Inbox" }).click();
        await panel.getByText("Review the rollout notes that finish drawing after opening?").first().click();
        await expect(panel.getByText("Preparing the rollout summary.")).toBeVisible({ timeout: 30_000 });
        await page.waitForTimeout(1_000);
        gateway.deliverDelayedCard();
        await expect(panel.getByText("Confirm the stage timing shown in the diagram before approving.")).toBeVisible({ timeout: 15_000 });
        await expect
          .poll(
            () =>
              page.evaluate(() => {
                const img = document.querySelector<HTMLImageElement>('[data-inbox-panel] [data-testid="inbox-entry-body"] img');
                return Boolean(img && img.complete && img.naturalHeight > 0);
              }),
            { timeout: 15_000 },
          )
          .toBe(true);
        await waitForEntryAtEnd(page, "[data-inbox-panel]");
        await expectElementInViewport(page, "[data-inbox-panel]", '[data-testid="inbox-entry-choices"]');
        await expectComposerInView(page, "[data-inbox-panel]");
      }
    });
  }

  test("3. short entry does not scroll and stands at the top on the page (light)", async ({ page }, testInfo) => {
    const gateway = createFakeGateway(page, "light");
    await gateway.install();
    await page.goto(`/inbox/${SHORT_ID}`);
    await expect(page.getByText("Seven days instead of thirty.")).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(async () => {
        const m = await readViewportMetrics(page, '[data-testid="inbox-entry-view"]');
        return Boolean(m && m.visible && m.revealed);
      })
      .toBe(true);
    const vp = (await readViewportMetrics(page, '[data-testid="inbox-entry-view"]'))!;
    expect(vp.scrollTop).toBe(0);
    expect(vp.scrollHeight).toBeLessThanOrEqual(vp.clientHeight + 1);
    const cardBox = await page.getByTestId("inbox-entry-card").boundingBox();
    expect(cardBox).not.toBeNull();
    expect(cardBox!.y - vp.rect.y).toBeLessThanOrEqual(48);
    await saveShot(page, testInfo, "page-desktop-3-short-light");
  });

  test("4. scrolled up by hand, a new reply leaves the view where it was on the page (light)", async ({ page }, testInfo) => {
    const gateway = createFakeGateway(page, "light");
    await gateway.install();
    await page.goto(`/inbox/${LONG_REPLIES_ID}`);
    const initial = await waitForEntryAtEnd(page, '[data-testid="inbox-entry-view"]');
    expect(initial.scrollTop).toBeGreaterThan(350);

    const vpBox = await page.locator('[data-testid="inbox-entry-view"] [data-chat-transcript-region] .overflow-y-auto').boundingBox();
    expect(vpBox).not.toBeNull();
    await page.mouse.move(vpBox!.x + vpBox!.width / 2, vpBox!.y + vpBox!.height / 2);
    for (let i = 0; i < 4; i += 1) {
      await page.mouse.wheel(0, -250);
      await page.waitForTimeout(60);
    }
    await expect
      .poll(async () => (await readViewportMetrics(page, '[data-testid="inbox-entry-view"]'))?.gap ?? 0)
      .toBeGreaterThan(350);
    const before = (await readViewportMetrics(page, '[data-testid="inbox-entry-view"]'))!;

    gateway.appendReply(LONG_REPLIES_ID, LATE_REPLY_TEXT);
    await expect(page.getByText(LATE_REPLY_TEXT)).toBeAttached({ timeout: 15_000 });
    await page.waitForTimeout(300);

    const after = (await readViewportMetrics(page, '[data-testid="inbox-entry-view"]'))!;
    expect(Math.abs(after.scrollTop - before.scrollTop)).toBeLessThanOrEqual(2);
    expect(after.gap).toBeGreaterThan(before.gap);
    await saveShot(page, testInfo, "page-desktop-4-scrolled-up-new-reply-light");
  });

  test("5. returning to a scrolled list keeps its place on the page and in the panel (light)", async ({ page }, testInfo) => {
    const gateway = createFakeGateway(page, "light");
    await gateway.install();

    // Desktop page (split view at 1280x800: list stays at its scroll position beside the opened entry).
    await page.goto("/inbox");
    const pageItem = page.getByText("Queued checklist item 12: confirm staging environment settings?").first();
    await expect(pageItem).toBeAttached({ timeout: 30_000 });
    await pageItem.scrollIntoViewIfNeeded();
    const pageListBefore = await page.evaluate(() => document.querySelector<HTMLElement>("[data-inbox-list-scroller]")?.scrollTop ?? null);
    expect(pageListBefore).not.toBeNull();
    expect(pageListBefore!).toBeGreaterThan(200);
    await pageItem.click();
    await waitForEntryAtEnd(page, '[data-testid="inbox-entry-view"]');
    const pageBack = page.getByRole("button", { name: "Back to the Inbox" });
    if (await pageBack.isVisible()) await pageBack.click();
    const pageListAfter = await page.evaluate(() => document.querySelector<HTMLElement>("[data-inbox-list-scroller]")?.scrollTop ?? null);
    expect(pageListAfter).not.toBeNull();
    expect(Math.abs(pageListAfter! - pageListBefore!)).toBeLessThanOrEqual(2);
    await saveShot(page, testInfo, "page-desktop-5-list-place-light");

    // Desktop panel (single column: list unmounts while entry is open and restores its scroll on Back).
    await page.goto("/");
    await openInboxPanel(page);
    const panel = page.locator("[data-inbox-panel]");
    const panelItem = panel.getByText("Queued checklist item 12: confirm staging environment settings?").first();
    await expect(panelItem).toBeAttached({ timeout: 30_000 });
    await panelItem.scrollIntoViewIfNeeded();
    const panelListBefore = await page.evaluate(
      () => document.querySelector<HTMLElement>("[data-inbox-panel] [data-inbox-list-scroller]")?.scrollTop ?? null,
    );
    expect(panelListBefore).not.toBeNull();
    expect(panelListBefore!).toBeGreaterThan(200);
    await panelItem.click();
    await waitForEntryAtEnd(page, "[data-inbox-panel]");
    await panel.getByRole("button", { name: "Back to the Inbox" }).click();
    await expect(panel.locator("[data-inbox-list-scroller]")).toBeVisible();
    const panelListAfter = await page.evaluate(() => document.querySelector<HTMLElement>("[data-inbox-panel] [data-inbox-list-scroller]")?.scrollTop ?? null);
    expect(panelListAfter).not.toBeNull();
    expect(Math.abs(panelListAfter! - panelListBefore!)).toBeLessThanOrEqual(2);
    await saveShot(page, testInfo, "panel-desktop-5-list-place-light");
  });

  test("6. pressing See the earlier version keeps that line in place on open and hide (desktop light)", async ({ page }, testInfo) => {
    const gateway = createFakeGateway(page, "light");
    await gateway.install();
    await page.goto(`/inbox/${LONG_UPDATED_ID}`);
    await waitForEntryAtEnd(page, '[data-testid="inbox-entry-view"]');

    const seeBtn = page.getByRole("button", { name: "See the earlier version" });
    await expect(seeBtn).toBeVisible();
    const beforeOpen = (await seeBtn.boundingBox())!;
    expect(beforeOpen).not.toBeNull();

    await seeBtn.click();
    await expect(page.getByTestId("inbox-entry-earlier")).toBeVisible();
    await page.waitForTimeout(150);
    const hideBtn = page.getByRole("button", { name: "Hide the earlier version" });
    const afterOpen = (await hideBtn.boundingBox())!;
    expect(afterOpen).not.toBeNull();
    expect(Math.abs(afterOpen.y - beforeOpen.y)).toBeLessThanOrEqual(2);
    await saveShot(page, testInfo, "page-desktop-6-earlier-open-light");

    await hideBtn.click();
    await expect(page.getByTestId("inbox-entry-earlier")).toHaveCount(0);
    await page.waitForTimeout(150);
    const afterHide = (await seeBtn.boundingBox())!;
    expect(afterHide).not.toBeNull();
    expect(Math.abs(afterHide.y - afterOpen.y)).toBeLessThanOrEqual(2);
    await saveShot(page, testInfo, "page-desktop-6-earlier-hidden-light");
  });

  test("7. settled entry opens on Conversation · N messages and pressing it shows the last reply (desktop light)", async ({ page }, testInfo) => {
    const gateway = createFakeGateway(page, "light");
    await gateway.install();
    await page.goto(`/inbox/${SETTLED_REPLIES_ID}`);
    await waitForEntryAtEnd(page, '[data-testid="inbox-entry-view"]');
    await expectElementInViewport(page, '[data-testid="inbox-entry-view"]', '[data-testid="inbox-entry-conversation-folded"]');
    await saveShot(page, testInfo, "page-desktop-7-settled-folded-light");

    await page.getByTestId("inbox-entry-conversation-folded").click();
    await expect(page.getByText(SETTLED_LAST_REPLY_TEXT)).toBeVisible({ timeout: 15_000 });
    await waitForEntryAtEnd(page, '[data-testid="inbox-entry-view"]');
    const vp = (await readViewportMetrics(page, '[data-testid="inbox-entry-view"]'))!;
    const lastReplyBox = await page.getByText(SETTLED_LAST_REPLY_TEXT).boundingBox();
    expect(lastReplyBox).not.toBeNull();
    expect(lastReplyBox!.y).toBeGreaterThanOrEqual(vp.rect.y - 2);
    expect(lastReplyBox!.y + lastReplyBox!.height).toBeLessThanOrEqual(vp.rect.bottom + 2);
    await saveShot(page, testInfo, "page-desktop-7-settled-unfolded-light");
  });
});

// --- Phone (390x844): page & sheet ------------------------------------------------------------------------------

test.describe("Inbox entry opens at its end (phone 390x844)", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  test.setTimeout(120_000);

  for (const theme of ["light", "dark"] as const) {
    test(`1. long entry with replies opens with the last reply in view on the phone page (${theme})`, async ({ page }, testInfo) => {
      const gateway = createFakeGateway(page, theme);
      await gateway.install();
      await page.goto(`/inbox/${LONG_REPLIES_ID}`);
      await expectThemeApplied(page, theme);
      await waitForEntryAtEnd(page, '[data-testid="inbox-entry-view"]');
      const vp = (await readViewportMetrics(page, '[data-testid="inbox-entry-view"]'))!;
      const lastReplyBox = await page.getByText(LAST_REPLY_TEXT).boundingBox();
      expect(lastReplyBox).not.toBeNull();
      expect(lastReplyBox!.y).toBeGreaterThanOrEqual(vp.rect.y - 2);
      expect(lastReplyBox!.y + lastReplyBox!.height).toBeLessThanOrEqual(vp.rect.bottom + 2);
      await expectComposerInView(page, '[data-testid="inbox-entry-view"]');
      await saveShot(page, testInfo, `page-phone-1-long-replies-${theme}`);
    });

    test(`2. long entry without replies opens on choices and reply box, including delayed text and picture on the phone page (${theme})`, async ({ page }, testInfo) => {
      const gateway = createFakeGateway(page, theme);
      await gateway.install();
      await page.goto(`/inbox/${LONG_NO_REPLIES_ID}`);
      await expectThemeApplied(page, theme);
      await waitForEntryAtEnd(page, '[data-testid="inbox-entry-view"]');
      await expectElementInViewport(page, '[data-testid="inbox-entry-view"]', '[data-testid="inbox-entry-choices"]');
      await expectComposerInView(page, '[data-testid="inbox-entry-view"]');
      await saveShot(page, testInfo, `page-phone-2-long-no-replies-${theme}`);

      await page.goto(`/inbox/${LONG_DELAYED_ID}`);
      await expect(page.getByText("Preparing the rollout summary.")).toBeVisible({ timeout: 30_000 });
      await page.waitForTimeout(1_000);
      gateway.deliverDelayedCard();
      await expect(page.getByText("Confirm the stage timing shown in the diagram before approving.")).toBeVisible({ timeout: 15_000 });
      await expect
        .poll(
          () =>
            page.evaluate(() => {
              const img = document.querySelector<HTMLImageElement>('[data-testid="inbox-entry-body"] img');
              return Boolean(img && img.complete && img.naturalHeight > 0);
            }),
          { timeout: 15_000 },
        )
        .toBe(true);
      await waitForEntryAtEnd(page, '[data-testid="inbox-entry-view"]');
      await expectElementInViewport(page, '[data-testid="inbox-entry-view"]', '[data-testid="inbox-entry-choices"]');
      await expectComposerInView(page, '[data-testid="inbox-entry-view"]');
      if (theme === "light") await saveShot(page, testInfo, "page-phone-2-delayed-light");
    });

    test(`1 & 2 in the phone sheet (${theme})`, async ({ page }, testInfo) => {
      const gateway = createFakeGateway(page, theme);
      await gateway.install();
      await page.goto("/");
      await expectThemeApplied(page, theme);
      await page.locator("[data-inbox-tray]").first().click({ timeout: 60_000 });
      const sheet = page.locator("[data-bell-sheet]");
      await expect(sheet).toBeVisible();

      await sheet.getByText("Approve the full migration checklist before tonight's cut?").first().click();
      await waitForEntryAtEnd(page, "[data-bell-sheet]");
      const vp = (await readViewportMetrics(page, "[data-bell-sheet]"))!;
      const lastReplyBox = await sheet.getByText(LAST_REPLY_TEXT).boundingBox();
      expect(lastReplyBox).not.toBeNull();
      expect(lastReplyBox!.y).toBeGreaterThanOrEqual(vp.rect.y - 2);
      expect(lastReplyBox!.y + lastReplyBox!.height).toBeLessThanOrEqual(vp.rect.bottom + 2);
      await expectComposerInView(page, "[data-bell-sheet]");
      await saveShot(page, testInfo, `sheet-phone-1-long-replies-${theme}`);

      await sheet.getByRole("button", { name: "Back to the Inbox" }).click();
      await sheet.getByText("Confirm the long release checklist without replies yet?").first().click();
      await waitForEntryAtEnd(page, "[data-bell-sheet]");
      await expectElementInViewport(page, "[data-bell-sheet]", '[data-testid="inbox-entry-choices"]');
      await expectComposerInView(page, "[data-bell-sheet]");
      await saveShot(page, testInfo, `sheet-phone-2-long-no-replies-${theme}`);

      if (theme === "light") {
        await sheet.getByRole("button", { name: "Back to the Inbox" }).click();
        await sheet.getByText("Review the rollout notes that finish drawing after opening?").first().click();
        await expect(sheet.getByText("Preparing the rollout summary.")).toBeVisible({ timeout: 30_000 });
        await page.waitForTimeout(1_000);
        gateway.deliverDelayedCard();
        await expect(sheet.getByText("Confirm the stage timing shown in the diagram before approving.")).toBeVisible({ timeout: 15_000 });
        await expect
          .poll(
            () =>
              page.evaluate(() => {
                const img = document.querySelector<HTMLImageElement>('[data-bell-sheet] [data-testid="inbox-entry-body"] img');
                return Boolean(img && img.complete && img.naturalHeight > 0);
              }),
            { timeout: 15_000 },
          )
          .toBe(true);
        await waitForEntryAtEnd(page, "[data-bell-sheet]");
        await expectElementInViewport(page, "[data-bell-sheet]", '[data-testid="inbox-entry-choices"]');
        await expectComposerInView(page, "[data-bell-sheet]");
      }
    });
  }

  test("3. short entry does not scroll and stands at the top on the phone page (light)", async ({ page }, testInfo) => {
    const gateway = createFakeGateway(page, "light");
    await gateway.install();
    await page.goto(`/inbox/${SHORT_ID}`);
    await expect(page.getByText("Seven days instead of thirty.")).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(async () => {
        const m = await readViewportMetrics(page, '[data-testid="inbox-entry-view"]');
        return Boolean(m && m.visible && m.revealed);
      })
      .toBe(true);
    const vp = (await readViewportMetrics(page, '[data-testid="inbox-entry-view"]'))!;
    expect(vp.scrollTop).toBe(0);
    expect(vp.scrollHeight).toBeLessThanOrEqual(vp.clientHeight + 1);
    const cardBox = await page.getByTestId("inbox-entry-card").boundingBox();
    expect(cardBox).not.toBeNull();
    expect(cardBox!.y - vp.rect.y).toBeLessThanOrEqual(48);
    await saveShot(page, testInfo, "page-phone-3-short-light");
  });

  test("4. scrolled up by hand, a new reply leaves the view where it was on the phone page (light)", async ({ page }, testInfo) => {
    const gateway = createFakeGateway(page, "light");
    await gateway.install();
    await page.goto(`/inbox/${LONG_REPLIES_ID}`);
    const initial = await waitForEntryAtEnd(page, '[data-testid="inbox-entry-view"]');
    expect(initial.scrollTop).toBeGreaterThan(350);

    const vpBox = await page.locator('[data-testid="inbox-entry-view"] [data-chat-transcript-region] .overflow-y-auto').boundingBox();
    expect(vpBox).not.toBeNull();
    await page.mouse.move(vpBox!.x + vpBox!.width / 2, vpBox!.y + vpBox!.height / 2);
    for (let i = 0; i < 4; i += 1) {
      await page.mouse.wheel(0, -250);
      await page.waitForTimeout(60);
    }
    await expect
      .poll(async () => (await readViewportMetrics(page, '[data-testid="inbox-entry-view"]'))?.gap ?? 0)
      .toBeGreaterThan(350);
    const before = (await readViewportMetrics(page, '[data-testid="inbox-entry-view"]'))!;

    gateway.appendReply(LONG_REPLIES_ID, LATE_REPLY_TEXT);
    await expect(page.getByText(LATE_REPLY_TEXT)).toBeAttached({ timeout: 15_000 });
    await page.waitForTimeout(300);

    const after = (await readViewportMetrics(page, '[data-testid="inbox-entry-view"]'))!;
    expect(Math.abs(after.scrollTop - before.scrollTop)).toBeLessThanOrEqual(2);
    expect(after.gap).toBeGreaterThan(before.gap);
    await saveShot(page, testInfo, "page-phone-4-scrolled-up-new-reply-light");
  });

  test("5. returning to a scrolled list keeps its place on the phone page (light)", async ({ page }, testInfo) => {
    const gateway = createFakeGateway(page, "light");
    await gateway.install();
    await page.goto("/inbox");
    const phoneItem = page.getByText("Queued checklist item 12: confirm staging environment settings?").first();
    await expect(phoneItem).toBeAttached({ timeout: 30_000 });
    await phoneItem.scrollIntoViewIfNeeded();

    // Measure the list's scroll position once the clicked row is scrolled into view.
    const before = await page.evaluate(() => {
      const row = [...document.querySelectorAll("button, [role='button']")].find((el) =>
        el.textContent?.includes("Queued checklist item 12"),
      );
      for (let node: HTMLElement | null = row?.parentElement ?? null; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if ((style.overflowY === "auto" || style.overflowY === "scroll") && node.scrollHeight > node.clientHeight + 10) {
          return node.scrollTop;
        }
      }
      return null;
    });
    expect(before).not.toBeNull();
    expect(before!).toBeGreaterThan(200);

    await phoneItem.click();
    await waitForEntryAtEnd(page, '[data-testid="inbox-entry-view"]');
    await page.getByRole("button", { name: "Back to the Inbox" }).click();
    await expect(phoneItem).toBeAttached({ timeout: 15_000 });

    const after = await page.evaluate(() => {
      const row = [...document.querySelectorAll("button, [role='button']")].find((el) =>
        el.textContent?.includes("Queued checklist item 12"),
      );
      for (let node: HTMLElement | null = row?.parentElement ?? null; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if ((style.overflowY === "auto" || style.overflowY === "scroll") && node.scrollHeight > node.clientHeight + 10) {
          return node.scrollTop;
        }
      }
      return null;
    });
    expect(after).not.toBeNull();
    expect(Math.abs(after! - before!)).toBeLessThanOrEqual(2);
    await saveShot(page, testInfo, "page-phone-5-list-place-light");
  });

  test("6. pressing See the earlier version keeps that line in place on open and hide (phone light)", async ({ page }, testInfo) => {
    const gateway = createFakeGateway(page, "light");
    await gateway.install();
    await page.goto(`/inbox/${LONG_UPDATED_ID}`);
    await waitForEntryAtEnd(page, '[data-testid="inbox-entry-view"]');

    const seeBtn = page.getByRole("button", { name: "See the earlier version" });
    await expect(seeBtn).toBeVisible();
    const beforeOpen = (await seeBtn.boundingBox())!;
    expect(beforeOpen).not.toBeNull();

    await seeBtn.click();
    await expect(page.getByTestId("inbox-entry-earlier")).toBeVisible();
    await page.waitForTimeout(150);
    const hideBtn = page.getByRole("button", { name: "Hide the earlier version" });
    const afterOpen = (await hideBtn.boundingBox())!;
    expect(afterOpen).not.toBeNull();
    expect(Math.abs(afterOpen.y - beforeOpen.y)).toBeLessThanOrEqual(2);
    await saveShot(page, testInfo, "page-phone-6-earlier-open-light");

    await hideBtn.click();
    await expect(page.getByTestId("inbox-entry-earlier")).toHaveCount(0);
    await page.waitForTimeout(150);
    const afterHide = (await seeBtn.boundingBox())!;
    expect(afterHide).not.toBeNull();
    expect(Math.abs(afterHide.y - afterOpen.y)).toBeLessThanOrEqual(2);
    await saveShot(page, testInfo, "page-phone-6-earlier-hidden-light");
  });

  test("7. settled entry opens on Conversation · N messages and pressing it shows the last reply (phone light)", async ({ page }, testInfo) => {
    const gateway = createFakeGateway(page, "light");
    await gateway.install();
    await page.goto(`/inbox/${SETTLED_REPLIES_ID}`);
    await waitForEntryAtEnd(page, '[data-testid="inbox-entry-view"]');
    await expectElementInViewport(page, '[data-testid="inbox-entry-view"]', '[data-testid="inbox-entry-conversation-folded"]');
    await saveShot(page, testInfo, "page-phone-7-settled-folded-light");

    await page.getByTestId("inbox-entry-conversation-folded").click();
    await expect(page.getByText(SETTLED_LAST_REPLY_TEXT)).toBeVisible({ timeout: 15_000 });
    await waitForEntryAtEnd(page, '[data-testid="inbox-entry-view"]');
    const vp = (await readViewportMetrics(page, '[data-testid="inbox-entry-view"]'))!;
    const lastReplyBox = await page.getByText(SETTLED_LAST_REPLY_TEXT).boundingBox();
    expect(lastReplyBox).not.toBeNull();
    expect(lastReplyBox!.y).toBeGreaterThanOrEqual(vp.rect.y - 2);
    expect(lastReplyBox!.y + lastReplyBox!.height).toBeLessThanOrEqual(vp.rect.bottom + 2);
    await saveShot(page, testInfo, "page-phone-7-settled-unfolded-light");
  });
});
