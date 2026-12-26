import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";

/**
 * The gateway for the Undo-toast specs (inbox-panel-undo-toast, mobile-inbox-sheet-undo-toast), answered in the
 * browser (page.routeWebSocket) on the dev server: two entries waiting for the operator, Dismiss with its Undo window
 * and Undo as the runtime does them (a dismissed entry leaves Waiting; an undone one is back), and a Trash with chats
 * in it so the sidebar's Empty Trash confirm can open.
 */

export const WS = "ws://127.0.0.1:18789/";
export const FIRST = { id: "req-merge", question: "Merge the composer queue fix into main?" };
export const NEXT = { id: "req-roll", question: "Roll the release to mai tonight?" };
const PROJECT = "00000000-0000-0000-0000-000000000000";
const METHODS = readFileSync(fileURLToPath(new URL("../../docs/technical/reference/rpc-methods.md", import.meta.url)), "utf8")
  .match(/`[a-z_]+\.[a-zA-Z_.]+`/g)!
  .map((m) => m.slice(1, -1));

export type Call = { method: string; params: Record<string, unknown> };

/** `more` answers a method first, for a spec that needs more of the app than the Inbox; undefined falls through. */
export function fakeInboxGateway(page: Page, more?: (method: string, params: Record<string, unknown>) => unknown) {
  const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const dismissed = new Set<string>();
  const calls: Call[] = [];
  const request = (entry: typeof FIRST, minutes: number) => ({
    id: entry.id,
    question: entry.question,
    status: dismissed.has(entry.id) ? "dismissed" : "pending",
    inboxKind: "question",
    expectReply: true,
    options: ["Yes", "Not yet"],
    tags: ["kind:question"],
    source: { kind: "agent", agentId: "main", displayName: "Mai", sessionKey: "agent:main:main" },
    replyTo: "agent:main:main",
    projectId: PROJECT,
    createdAt: at(minutes),
    updatedAt: at(minutes),
    revision: 1,
  });
  const rows = () => [request(FIRST, 5), request(NEXT, 9)].filter((row) => !dismissed.has(row.id));
  const thread = (id: string) => {
    const entry = id === NEXT.id ? NEXT : FIRST;
    return {
      id: entry.id,
      revision: 1,
      unread: false,
      body: { markdown: `**${entry.question}**` },
      messages: [{ id: `${entry.id}-a1`, role: "agent", at: at(2), parts: [{ type: "text", text: "Ready when you are." }] }],
      replyTarget: { agentId: "main", agentName: "Mai", live: true },
      request: request(entry, entry === NEXT ? 9 : 5),
    };
  };
  const answer = (method: string, params: Record<string, unknown>): unknown => {
    const own = more?.(method, params);
    if (own !== undefined) return own;
    switch (method) {
      case "onboard.status":
        return { hasCredentials: true, providers: [], accountOrder: {} };
      case "onboarding.status":
        return { onboarded: true };
      case "operator.inboxList":
      case "operator.inboxListAll": {
        const list = params.view !== "history" && params.recipient !== "others" ? rows() : [];
        return { requests: list, hasMore: false, nextCursor: null, counts: { total: list.length, unread: 0 } };
      }
      case "operator.inboxThread":
      case "operator.inboxThreadAll":
        return thread(String(params.id ?? ""));
      case "operator.listRequests":
        return { requests: params.status === "pending" ? rows() : [] };
      case "operator.dismissRequest": {
        const id = String(params.requestId);
        dismissed.add(id);
        return { ok: true, request: { ...request(id === NEXT.id ? NEXT : FIRST, 5), dismissUndoUntil: new Date(Date.now() + 10_000).toISOString() } };
      }
      case "operator.undoDismiss": {
        const id = String(params.requestId);
        dismissed.delete(id);
        return { ok: true, request: request(id === NEXT.id ? NEXT : FIRST, 5) };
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
        return { count: 2 };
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
  return {
    calls,
    async install() {
      await page.routeWebSocket(WS, (ws) => {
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
          calls.push({ method: frame.method, params: frame.params ?? {} });
          ws.send(JSON.stringify({ type: "res", id: frame.id, ok: true, payload: answer(frame.method, frame.params ?? {}) }));
        });
      });
      await page.addInitScript((url) => {
        window.localStorage.setItem("oc:gateway", JSON.stringify({ url, token: "test-token", sessionKey: "agent:main:main", language: "English", sidecarUrl: "", sidecarToken: "" }));
        // The home page's one-off announcement, already seen.
        window.localStorage.setItem("player-one:home-announcement:v1-beta-community:dismissed", "1");
      }, WS);
    },
  };
}

/**
 * What a press at the middle of an element would land on: the top element there that takes pointer events, with its
 * ancestors (tag and data attributes), and whether it is that element or inside it. Playwright's click refuses the
 * same way ("<div data-inbox-panel-dim> intercepts pointer events").
 */
export async function pressLandsOn(page: Page, selector: string) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return { found: false, inside: false, hit: "" };
    const box = el.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    const describe = (node: Element) =>
      `${node.tagName.toLowerCase()}${[...node.attributes].filter((a) => a.name.startsWith("data-")).map((a) => `[${a.name}]`).join("")}`;
    const chain: string[] = [];
    for (let node = hit; node && chain.length < 4; node = node.parentElement) chain.push(describe(node));
    return { found: true, inside: Boolean(hit && (hit === el || el.contains(hit))), hit: chain.join(" < ") || "nothing" };
  }, selector);
}

/** Waits until the element stops moving (a toast slides in over 400 ms), as it is when a person presses it. */
export async function settled(page: Page, selector: string) {
  await page.waitForFunction(
    (sel) =>
      new Promise<boolean>((resolve) => {
        const rect = () => JSON.stringify(document.querySelector(sel)?.getBoundingClientRect() ?? null);
        const first = rect();
        setTimeout(() => resolve(first !== "null" && rect() === first), 150);
      }),
    selector,
  );
}
