/**
 * A stand-in for the runtime behind gallery-item-windows.tsx: one chat with a card that takes a name and a to-do list,
 * the same on every page, so what one page shows of another came through the browser alone. Before them stands an
 * answered card with a heading of its own held to two lines and a long word in its tag (ui-cards/styles/chat.css).
 *
 * `window.__itemWindows` is the check's control: `calls`, what the page asked of the runtime, and `signOut()`, the
 * person's own sign-out as it is stored.
 */
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../src/components/ui-cards/host/canon";
import type { CardRecord } from "../src/components/ui-cards/host/cardRecord";
import type { GatewayClient } from "../src/gateway/client";
import { defaultConfig, saveConfig } from "../src/gateway/settings";
import type { ResponseFrame } from "../src/gateway/types";

type Row = Record<string, unknown>;

export const SESSION_KEY = "agent:main:chat-2";
// Kept in step with gallery-item-windows.check.mjs.
const UI_ID = "ui_marketstallcardaaaaa";
const HEADED_ID = "ui_heldheadingcardaaaaa";
const TODO_CALL = "call-todo-1";

const CARD: CardRecord = {
  version: A2UI_VERSION,
  catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
  uiId: UI_ID,
  sessionKey: SESSION_KEY,
  projectId: null,
  title: "The sign for the stall",
  spec: {
    components: [
      { id: "root", component: "Column", children: ["name", "actions"] },
      { id: "name", component: "TextField", label: "Name on the sign", value: { path: "/name" } },
      { id: "actions", component: "Row", children: ["confirm"] },
      { id: "confirm", component: "Button", label: "Send", action: { event: { name: "confirm" } } },
    ],
  },
  data: { name: "" },
  finalActions: ["confirm"],
  wait: true,
  round: 1,
  revision: 1,
  state: "open",
  allowedSenders: null,
  chatPending: false,
  ownerAgentId: null,
  notes: null,
  createdAt: "2026-10-07T00:00:00.000Z",
  updatedAt: "2026-10-07T00:00:00.000Z",
  answeredEntryId: null,
};

const HEADED: CardRecord = {
  ...CARD,
  uiId: HEADED_ID,
  title: "The plan for Saturday",
  spec: {
    components: [
      { id: "root", component: "Column", children: ["heading", "place", "actions"] },
      { id: "heading", component: "Text", variant: "h3", maxLines: 2, text: "Where the stall stands on Saturday, and who opens it" },
      { id: "place", component: "TextField", label: "Place", value: { path: "/place" } },
      { id: "actions", component: "Row", children: ["review"] },
      { id: "review", component: "Button", label: "Ask for a review", doneLabel: "Review requested", action: { event: { name: "review" } } },
    ],
  },
  data: { place: "By the fountain" },
  finalActions: ["review"],
  state: "answered",
  answeredEntryId: "row-4",
};

const LIST = {
  status: "ok",
  action: "edit",
  revision: 1,
  updatedAt: 1_760_000_000_000,
  items: [
    { id: "item-1", text: "Print the price signs", status: "completed" },
    { id: "item-2", text: "Load the van", status: "in_progress" },
    { id: "item-3", text: "Pack the cash box", status: "pending" },
  ],
};

const text = (value: string) => [{ type: "text", text: value }];
const call = (id: string, name: string, args: Row) => [{ type: "toolCall", id, name, arguments: args }];
const shown = (id: string, uiId: string) => ({ role: "toolResult", toolCallId: id, toolName: "ui_show", content: text(JSON.stringify({ uiId, status: "waiting" })) });
const pressed = { uiId: HEADED_ID, action: "review", round: 1, revision: 1 };
const ROWS: Row[] = [
  { role: "user", content: text("Is the plan ready?") },
  { role: "assistant", content: call("call-card-0", "ui_show", { title: HEADED.title }) },
  shown("call-card-0", HEADED_ID),
  { role: "user", content: text(`${HEADED.title}: review\n\n<!-- ui_response:${HEADED_ID} ${JSON.stringify(pressed)} -->`), __playerOne: { uiResponse: pressed } },
  { role: "user", content: text("Help me get ready for the market on Saturday.") },
  { role: "assistant", content: text("I need one thing from you.") },
  { role: "assistant", content: call("call-card-1", "ui_show", { title: CARD.title }) },
  shown("call-card-1", UI_ID),
  { role: "user", content: text("And what is left to do?") },
  { role: "assistant", content: text("Here is the list.") },
  { role: "assistant", content: call(TODO_CALL, "todo", { action: "edit" }) },
  { role: "toolResult", toolCallId: TODO_CALL, toolName: "todo", content: text(JSON.stringify(LIST)) },
  { role: "assistant", content: text("The van is next.") },
].map((row, index) => ({
  ...row,
  timestamp: 1_760_000_000_000 + index * 1000,
  ...(row.role === "assistant" ? { model: "claude-opus-5-5", provider: "anthropic" } : {}),
  __playerOne: { ...(row as Row).__playerOne as Row | undefined, id: `row-${index + 1}`, seq: index + 1 },
}));

export type ItemWindowsControl = { calls: Array<{ method: string; params: Row }>; signOut: () => void };

export function installItemWindowsRuntime(gateway: GatewayClient): void {
  const calls: ItemWindowsControl["calls"] = [];
  const latest = ROWS.length;
  const page = ({ after, limit = latest }: { after?: number; limit?: number }) => {
    const messages = after === undefined ? ROWS.slice(-limit) : ROWS.slice(after, after + limit);
    const first = after === undefined ? Math.max(1, latest - limit + 1) : after + 1;
    return {
      sessionId: "session-item-windows",
      messages,
      hasMore: after === undefined ? first > 1 : after + messages.length < latest,
      oldestSeq: messages.length > 0 ? first : null,
      latestSeq: latest,
      totalCount: latest,
      lineage: "lineage-item-windows",
      throughSeq: latest,
      rev: `${latest}:${latest}`,
      resetRequired: false,
    };
  };
  const idle = { sessionKey: SESSION_KEY, state: "idle", active: false, compacting: false, awaitingUser: false, source: "idle", updatedAt: 1_760_000_000_000 };
  const answers: Record<string, (params: Row) => unknown> = {
    "chat.history.page": page,
    "chat.history": () => ({ messages: ROWS, status: null, activeRunId: null }),
    "chat.activity": () => ({ status: null, activeRunId: null, queuedRunPending: false, autoContinuationPending: null, sessionActivity: idle }),
    "chat.queue.list": () => ({ sessionKey: SESSION_KEY, paused: false, pauseReason: null, revision: 0, items: [] }),
    "exec.approval.list": () => ({ approvals: [] }),
    "sessions.messages.subscribe": () => ({ subscribed: true }),
    "panels.get": () => ({ state: { tabs: [], activeTabId: null, rev: 1 } }),
    "ui.cards.get": ({ uiId }) => ({ card: [CARD, HEADED].find((card) => card.uiId === uiId) ?? null }),
    "todo.get": () => LIST,
  };
  Object.defineProperty(gateway, "features", {
    value: { methods: ["chat.history.page", "chat.activity", "sessions.messages.subscribe", "ui.cards.get"], events: [] },
  });
  const others = gateway.request.bind(gateway);
  gateway.request = async (method: string, params: Row = {}): Promise<ResponseFrame> => {
    calls.push({ method, params });
    const answer = answers[method];
    return answer ? { type: "res", id: method, ok: true, payload: answer(params) } : others(method, params);
  };
  const control: ItemWindowsControl = { calls, signOut: () => saveConfig({ ...defaultConfig }) };
  (window as unknown as { __itemWindows: ItemWindowsControl }).__itemWindows = control;
}
