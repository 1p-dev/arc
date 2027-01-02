import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";

/**
 * An Inbox entry's reply box under live use: a reply sent, then a sentence typed at human speed while the entry and
 * the list re-read on live events, with the agent busy so the thread carries the sent reply only seconds later.
 *
 * Every animation frame a probe records the box's node and text and how many times the sent reply shows in the
 * thread. Nothing typed may be lost or re-shown, and the sent reply must show from Enter on, once, until the thread
 * carries it, and after. (17 Dec 2026: a sent reply vanished on the next re-read and came back when its turn landed.)
 *
 * The gateway socket is answered in the browser (page.routeWebSocket); it runs on the dev server, no build or runtime.
 */

const WS = "ws://127.0.0.1:18789/";
const ENTRY_ID = "req-merge";
const PROJECT = "00000000-0000-0000-0000-000000000000";
const REPLY_LAG_MS = 6000;
const SENT = "Where is it?";
const SENTENCE = "Merge it once the review lands, and tell me when the roll goes out.";
const METHODS = readFileSync(fileURLToPath(new URL("../../docs/technical/reference/rpc-methods.md", import.meta.url)), "utf8")
  .match(/`[a-z_]+\.[a-zA-Z_.]+`/g)!
  .map((m) => m.slice(1, -1));

type Sample = { t: number; node: number; value: string | null; hiddenBy: string; shown: number };

function fakeGateway(page: Page) {
  const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const replies: Array<{ visibleAt: number; message: Record<string, unknown> }> = [];
  const live: Array<Record<string, unknown>> = [];
  let revision = 1;
  let socket: WebSocketRoute | null = null;
  let seq = 0;
  const request = () => ({
    id: ENTRY_ID,
    question: "Merge the composer queue fix into main?",
    status: "pending",
    inboxKind: "question",
    expectReply: true,
    options: ["Merge", "Hold"],
    recommendation: "Merge",
    tags: ["kind:question"],
    source: { kind: "agent", agentId: "main", displayName: "Mai", sessionKey: "agent:main:main" },
    replyTo: "agent:main:main",
    projectId: PROJECT,
    createdAt: at(5),
    updatedAt: at(1),
    revision,
  });
  const thread = () => ({
    id: ENTRY_ID,
    revision,
    unread: false,
    body: { markdown: "**I recommend Merge.** It stops a queued message being sent twice after a reconnect." },
    messages: [
      { id: "a1", role: "agent", at: at(2), parts: [{ type: "text", text: "Ready when you are." }] },
      ...live,
      ...replies.filter((r) => Date.now() >= r.visibleAt).map((r) => r.message),
    ].sort((a, b) => String(a.at).localeCompare(String(b.at))),
    replyTarget: { agentId: "main", agentName: "Mai", live: true },
    request: request(),
  });
  const answer = (method: string, params: Record<string, unknown>): unknown => {
    switch (method) {
      case "onboard.status":
        return { hasCredentials: true, providers: [], accountOrder: {} };
      case "onboarding.status":
        return { onboarded: true };
      case "operator.inboxList":
      case "operator.inboxListAll": {
        const rows = params.view !== "history" && params.recipient !== "others" ? [request()] : [];
        return { requests: rows, hasMore: false, nextCursor: null, counts: { total: rows.length, unread: 0 } };
      }
      case "operator.inboxThread":
      case "operator.inboxThreadAll":
        return thread();
      case "operator.listRequests":
        return { requests: params.status === "pending" ? [request()] : [] };
      case "operator.replyToRequest": {
        const id = `op-${replies.length + 1}`;
        const sentAt = new Date().toISOString();
        // As the runtime: a reply is a queued turn, so the thread carries it only once its turn is written.
        replies.push({ visibleAt: Date.now() + REPLY_LAG_MS, message: { id, role: "operator", at: sentAt, parts: [{ type: "text", text: String(params.message ?? "") }] } });
        return { ok: true, requestId: ENTRY_ID, runId: `run-${id}`, userMessageId: id, sessionKey: "agent:main:main", replyTurnAt: sentAt, request: request() };
      }
      case "operator.markNoticesRead":
        return { ok: true, marked: 0, skipped: [] };
      case "agents.list":
        return { agents: [{ id: "main", name: "Mai", identity: { name: "Mai" } }], defaultId: "main" };
      case "agents.profiles":
        return { profiles: [] };
      case "agent-tags.bulk":
        return { agentTags: {} };
      case "agent.sandbox.list":
        return { sandboxed: [] };
      case "project.list":
        return { projects: [{ id: PROJECT, name: "Player One" }], pinnedProjectIds: [] };
      case "project.members.list":
        return { entityIds: ["main"], linkedEntityIds: ["main"] };
      case "contacts.operator.get":
        return { identity: { contactId: "contact-dana", handle: "dana", displayName: "Dana Reyes", name: "Dana Reyes", description: "Operator" } };
      case "site.settings.get":
        return { settings: { siteName: "Player One", siteDescription: "AI agent orchestration platform" } };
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
        return { prefs: {} };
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
      default:
        return {};
    }
  };
  const send = (event: string, payload: unknown) => socket?.send(JSON.stringify({ type: "event", event, payload, seq: ++seq }));
  let ticks = 0;
  return {
    async install() {
      await page.routeWebSocket(WS, (ws) => {
        socket = ws;
        ws.send(JSON.stringify({ type: "event", event: "connect.challenge", payload: { nonce: `nonce-${Date.now()}` } }));
        ws.onMessage((raw) => {
          const frame = JSON.parse(String(raw)) as { type: string; id: string; method: string; params?: Record<string, unknown> };
          if (frame.type !== "req") return;
          if (frame.method === "connect") {
            ws.send(JSON.stringify({
              type: "res", id: frame.id, ok: true,
              payload: {
                type: "hello-ok",
                protocol: 3,
                server: { version: "4.0.90", host: "test", connId: "c-1", commit: "0000000000" },
                features: { methods: METHODS, events: [] },
                snapshot: { presence: [], health: {}, stateVersion: { presence: 0, health: 0 }, uptimeMs: 1000 },
                policy: { maxPayload: 26214400, tickIntervalMs: 30000 },
                auth: { role: "operator", scopes: ["operator.admin", "operator.read", "operator.write", "operator.approvals", "operator.pairing"] },
              },
            }));
            return;
          }
          ws.send(JSON.stringify({ type: "res", id: frame.id, ok: true, payload: answer(frame.method, frame.params ?? {}) }));
        });
      });
      await page.addInitScript((url) => {
        window.localStorage.setItem("oc:gateway", JSON.stringify({ url, token: "test-token", sessionKey: "agent:main:main", language: "English", sidecarUrl: "", sidecarToken: "" }));
      }, WS);
    },
    /** The live events of a working day: the entry and list changing, the session index, a run, an agent's update. */
    tick() {
      ticks += 1;
      send("arc.changed", { reason: "question", what: "request", id: ENTRY_ID });
      send("sessions.changed", { sessionKey: "agent:main:main", reason: "update" });
      send("chat", { runId: "run-live", sessionKey: "agent:main:main", state: "delta" });
      if (ticks % 3 === 0) {
        revision += 1;
        live.push({ id: `a-live-${ticks}`, role: "agent", at: new Date().toISOString(), parts: [{ type: "text", text: `Update ${ticks}: still checking.` }] });
        send("arc.changed", { reason: "question", what: "session", id: ENTRY_ID });
      }
    },
  };
}

async function installProbe(page: Page) {
  await page.addInitScript((sent) => {
    const w = window as unknown as { __probe: { samples: Sample[]; ids: WeakMap<Element, number>; next: number; last: string } };
    w.__probe = { samples: [], ids: new WeakMap(), next: 1, last: "" };
    const frame = () => {
      const view = document.querySelector('[data-testid="inbox-entry-view"]');
      const box = view?.querySelector("textarea") ?? null;
      if (box && !w.__probe.ids.has(box)) w.__probe.ids.set(box, w.__probe.next++);
      let hiddenBy = "";
      for (let el: Element | null = box; el && !hiddenBy; el = el.parentElement) {
        const style = getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) < 0.05) hiddenBy = el.tagName;
      }
      const leaves = view ? [...view.querySelectorAll("*")].filter((el) => el.tagName !== "TEXTAREA" && el.children.length === 0) : [];
      const shown = leaves.map((el) => el.textContent ?? "").join("\n").split(sent).length - 1;
      const sample = { t: Math.round(performance.now()), node: box ? w.__probe.ids.get(box)! : 0, value: box ? box.value : null, hiddenBy, shown };
      const key = JSON.stringify({ ...sample, t: 0 });
      if (key !== w.__probe.last) {
        w.__probe.last = key;
        w.__probe.samples.push(sample);
      }
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }, SENT);
}

async function typeUnderLiveEvents(page: Page, gateway: ReturnType<typeof fakeGateway>) {
  const box = page.locator('[data-testid="inbox-entry-view"] textarea').first();
  await expect(box).toBeVisible({ timeout: 60_000 });
  await box.click();
  const timer = setInterval(() => gateway.tick(), 700);
  try {
    await page.keyboard.type(SENT, { delay: 90 });
    await expect(box).toHaveValue(SENT);
    await page.keyboard.press("Enter");
    // Sent: the box empties at once.
    await expect(box).toHaveValue("", { timeout: 5000 });
    for (const ch of SENTENCE) {
      await page.keyboard.type(ch);
      await page.waitForTimeout(80 + Math.floor(Math.random() * 40));
    }
    // Until well after the thread carries the sent reply.
    await page.waitForTimeout(REPLY_LAG_MS);
  } finally {
    clearInterval(timer);
  }
  await expect(box).toHaveValue(SENTENCE);
  const samples = await page.evaluate(() => (window as unknown as { __probe: { samples: Sample[] } }).__probe.samples);

  // The box: one node, never hidden, and its text only ever grows, but for the one clear when the reply was sent.
  const typed = samples.filter((s) => s.value !== null);
  expect(new Set(typed.map((s) => s.node)).size).toBe(1);
  expect(typed.filter((s) => s.hiddenBy)).toEqual([]);
  let clears = 0;
  for (let i = 1; i < typed.length; i += 1) {
    const before = typed[i - 1].value!;
    const now = typed[i].value!;
    if (now.startsWith(before)) continue;
    // Enter clears the box, and the next keys may land in the same frame.
    if (before === SENT && SENTENCE.startsWith(now)) {
      clears += 1;
      continue;
    }
    throw new Error(`the box went from ${JSON.stringify(before)} to ${JSON.stringify(now)}`);
  }
  expect(clears).toBe(1);

  // The sent reply: once it shows, it shows once, and never goes away.
  const firstShown = samples.findIndex((s) => s.shown > 0);
  expect(firstShown).toBeGreaterThanOrEqual(0);
  expect(samples.slice(firstShown).map((s) => s.shown).filter((n) => n !== 1)).toEqual([]);
}

test.describe("an Inbox entry's reply box under live use", () => {
  test.setTimeout(120_000);
  test("on the Inbox page", async ({ page }) => {
    const gateway = fakeGateway(page);
    await gateway.install();
    await installProbe(page);
    await page.goto(`/inbox/${ENTRY_ID}`);
    await typeUnderLiveEvents(page, gateway);
  });

  test("in the panel over a chat", async ({ page }) => {
    const gateway = fakeGateway(page);
    await gateway.install();
    await installProbe(page);
    await page.goto("/");
    await page.waitForSelector("[data-shell-corner-root]", { timeout: 60_000 });
    await page.evaluate(async () => {
      const path = "/src/lib/inbox/inbox-open.ts";
      const { openInbox } = (await import(/* @vite-ignore */ path)) as { openInbox: () => void };
      openInbox();
    });
    await page.getByText("Merge the composer queue fix into main?").first().click();
    await typeUnderLiveEvents(page, gateway);
  });
});
