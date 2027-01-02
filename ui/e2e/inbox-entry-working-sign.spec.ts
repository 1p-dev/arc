import { mkdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";

/**
 * An Inbox entry's conversation shows the chat's working sign while the agent works on the operator's reply: from
 * the moment the reply is accepted, "Waiting its turn" while it is queued behind the agent's other work, the plain
 * sign once its run starts, and nothing once the run ends and the reply shows. When the reply never reaches the
 * thread, the sign still ends with the run.
 *
 * The gateway socket is answered in the browser (page.routeWebSocket), with the frames as the runtime broadcasts
 * them: `agent` lifecycle start and `chat` final for the reply's run id, the one `operator.replyToRequest` returns.
 * Set SHOTS_DIR to keep a picture of each step.
 */

const WS = "ws://127.0.0.1:18789/";
const ENTRY_ID = "op_mxri26wu_d86299e1";
const PROJECT = "00000000-0000-0000-0000-000000000000";
const SESSION = "agent:main:main";
const SENT = "we dont support gemini anymore!";
const ANSWER = "You're right that Gemini CLI is gone. These lines are about Antigravity, which we still use.";
const METHODS = readFileSync(fileURLToPath(new URL("../../docs/technical/reference/rpc-methods.md", import.meta.url)), "utf8")
  .match(/`[a-z_]+\.[a-zA-Z_.]+`/g)!
  .map((m) => m.slice(1, -1));
const SHOTS = process.env.SHOTS_DIR ?? "";

function fakeGateway(page: Page) {
  const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  let socket: WebSocketRoute | null = null;
  let seq = 0;
  let revision = 1;
  const rows: Array<Record<string, unknown>> = [
    { id: "o1", role: "operator", at: at(4), parts: [{ type: "text", text: "give me a link to it" }] },
    { id: "a1", role: "agent", at: at(4), parts: [{ type: "text", text: "Here's the full wording, open beside the chat." }] },
  ];
  const reply: { runId: string; at: string } = { runId: "", at: "" };
  let state: "answering" | "replied" | null = null;
  /** Whether the agent is on another turn of the same chat, as `sessions.active` lists it. */
  let busy = false;
  const request = () => ({
    id: ENTRY_ID,
    question: "Add these lines to the Antigravity skill, so agents know where sign-ins live?",
    tagline: "Windows holds one Antigravity sign-in; Linux one per coder",
    status: "pending",
    inboxKind: "question",
    expectReply: true,
    options: ["Add them", "Change something"],
    tags: ["kind:question"],
    source: { kind: "agent", agentId: "main", displayName: "Mai", sessionKey: SESSION },
    replyTo: SESSION,
    projectId: PROJECT,
    createdAt: at(240),
    updatedAt: at(4),
    revision,
    ...(reply.runId ? { replyTurnRunId: reply.runId, replyTurnAt: reply.at } : {}),
    ...(state ? { conversationState: state } : {}),
  });
  const thread = () => ({
    id: ENTRY_ID,
    revision,
    unread: false,
    body: { markdown: "Windows holds one sign-in, shared with the Antigravity app. A second account goes on Linux, one sign-in per coder." },
    messages: rows,
    ...(state ? { conversationState: state } : {}),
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
        const list = params.view !== "history" && params.recipient !== "others" ? [request()] : [];
        return { requests: list, hasMore: false, nextCursor: null, counts: { total: list.length, unread: 0 } };
      }
      case "operator.inboxThread":
      case "operator.inboxThreadAll":
        return thread();
      case "operator.listRequests":
        return { requests: params.status === "pending" ? [request()] : [] };
      case "operator.replyToRequest": {
        // As the runtime: the reply is a queued turn whose run id comes back at once; the thread carries the reply
        // once its turn is written.
        reply.runId = "4f1ac2e3-reply-run";
        reply.at = new Date().toISOString();
        state = "answering";
        rows.push({ id: String(params.idempotencyKey), role: "operator", at: reply.at, parts: [{ type: "text", text: String(params.message ?? "") }] });
        return { ok: true, requestId: ENTRY_ID, runId: reply.runId, userMessageId: params.idempotencyKey, sessionKey: SESSION, replyTurnAt: reply.at, request: request() };
      }
      case "sessions.active":
        // Read once after the accept: the entry says the reply waits only when another run is on its session.
        return {
          ts: Date.now(),
          runs: busy
            ? [{ sessionKey: SESSION, sessionId: "s-busy", runId: "run-busy", agentId: "main", projectId: PROJECT, startedAt: Date.now() - 20_000, origin: "chat" }]
            : [],
        };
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
        window.localStorage.setItem("aa-theme", "dark");
      }, WS);
    },
    /** The busy turn ahead of the reply: another run of the same chat starting and streaming. */
    otherRunWorking() {
      busy = true;
      send("agent", { runId: "run-busy", seq: 1, stream: "lifecycle", ts: Date.now(), sessionKey: SESSION, data: { phase: "start" } });
      send("chat", { runId: "run-busy", sessionKey: SESSION, seq: 2, state: "delta", message: { role: "assistant", content: [{ type: "text", text: "Relaying to the Arc lead." }], timestamp: Date.now() } });
    },
    /** The reply's own run starts (server-chat.ts broadcasts the lifecycle frame to every client). */
    replyRunStarts() {
      busy = false;
      send("agent", { runId: reply.runId, seq: 1, stream: "lifecycle", ts: Date.now(), sessionKey: SESSION, data: { phase: "start", startedAt: Date.now() } });
    },
    /** The reply's run ends with its answer; `shown` false is the reader that lost it (17 Dec 16:21). */
    replyRunEnds(shown: boolean) {
      if (shown) {
        rows.push({ id: "a2", role: "agent", at: new Date().toISOString(), runId: reply.runId, parts: [{ type: "text", text: ANSWER }] });
      }
      state = "replied";
      revision += 1;
      send("chat", { runId: reply.runId, sessionKey: SESSION, seq: 9, state: "final", message: { role: "assistant", content: [{ type: "text", text: ANSWER }], timestamp: Date.now() } });
      send("agent", { runId: reply.runId, seq: 10, stream: "lifecycle", ts: Date.now(), sessionKey: SESSION, data: { phase: "end", stopReason: "stop" } });
      send("arc.changed", { what: "session", sessionKey: SESSION, reason: "question" });
    },
  };
}

const view = (page: Page) => page.locator('[data-testid="inbox-entry-view"]').first();
const line = (page: Page) => view(page).locator('[data-testid="progress-line"]');
const ribbons = (page: Page) => page.locator('[data-thread-ribbon-band][data-playing="true"]');

async function lineWords(page: Page): Promise<string> {
  const words = line(page).locator(".progress-line__words").first();
  if ((await words.count()) === 0) return "";
  return (await words.innerText()).replace(/\s+/g, " ").trim();
}

async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

async function sendReply(page: Page) {
  const box = view(page).locator("textarea").first();
  await expect(box).toBeVisible({ timeout: 60_000 });
  await box.click();
  await page.keyboard.type(SENT, { delay: 30 });
  await page.keyboard.press("Enter");
  await expect(box).toHaveValue("", { timeout: 5000 });
}

async function openEntry(page: Page, surface: "page" | "panel", width: number) {
  if (surface === "page") {
    await page.goto(`/inbox/${ENTRY_ID}`);
  } else {
    await page.goto("/");
    if (width <= 767) {
      await page.locator("[data-inbox-tray]").first().click({ timeout: 60_000 });
    } else {
      await page.waitForSelector("[data-shell-corner-root]", { timeout: 60_000 });
      await page.evaluate(async () => {
        const path = "/src/lib/inbox/inbox-open.ts";
        const { openInbox } = (await import(/* @vite-ignore */ path)) as { openInbox: () => void };
        openInbox();
      });
    }
    await page.getByText("Add these lines to the Antigravity skill").first().click();
  }
  await expect(view(page)).toBeVisible({ timeout: 60_000 });
}

for (const width of [1440, 390] as const) {
  for (const surface of ["page", "panel"] as const) {
    test.describe(`an Inbox entry's working sign, ${surface} at ${width}`, () => {
      test.use({ viewport: width === 1440 ? { width: 1440, height: 900 } : { width: 390, height: 844 }, hasTouch: width === 390, isMobile: width === 390 });
      test.setTimeout(120_000);

      test("shows from the accept, waits its turn, works, and goes when the reply shows", async ({ page }) => {
        const gateway = fakeGateway(page);
        await gateway.install();
        await openEntry(page, surface, width);
        // Nothing runs before a reply is sent.
        await expect(line(page)).toHaveCount(0);
        await shot(page, `${surface}-${width}-0-before`);

        gateway.otherRunWorking();
        await sendReply(page);
        await expect(line(page)).toBeVisible({ timeout: 2000 });
        await shot(page, `${surface}-${width}-1-accepted`);

        await expect.poll(() => lineWords(page), { timeout: 5000 }).toBe("Waiting its turn");
        await expect(ribbons(page)).not.toHaveCount(0);
        await expect(view(page).getByRole("button", { name: /stop reply/i })).toHaveCount(0);
        await shot(page, `${surface}-${width}-2-waiting`);

        gateway.replyRunStarts();
        await expect.poll(() => lineWords(page), { timeout: 5000 }).not.toBe("Waiting its turn");
        await expect(line(page)).toBeVisible();
        await shot(page, `${surface}-${width}-3-running`);

        gateway.replyRunEnds(true);
        await expect(view(page).getByText(ANSWER)).toBeVisible({ timeout: 5000 });
        await expect(line(page)).toHaveCount(0, { timeout: 5000 });
        await expect(ribbons(page)).toHaveCount(0);
        await shot(page, `${surface}-${width}-4-landed`);
      });

      test("goes with the run's end even when the reply never reaches the thread", async ({ page }) => {
        const gateway = fakeGateway(page);
        await gateway.install();
        await openEntry(page, surface, width);
        await sendReply(page);
        gateway.replyRunStarts();
        await expect(line(page)).toBeVisible({ timeout: 2000 });
        gateway.replyRunEnds(false);
        await expect(line(page)).toHaveCount(0, { timeout: 6000 });
        await expect(ribbons(page)).toHaveCount(0);
        await expect(view(page).getByText(SENT)).toBeVisible();
        await shot(page, `${surface}-${width}-5-lost-reply-ended`);
      });
    });
  }
}
