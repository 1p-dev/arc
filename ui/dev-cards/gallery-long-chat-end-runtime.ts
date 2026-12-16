/**
 * A stand-in for the runtime under a long chat whose latest rows mostly draw nothing (gallery-long-chat-end.tsx).
 *
 * 140 rows of ordinary turns, then 250 system rows of a type that draws no card (`sidekick-mode-changed`,
 * ui/src/lib/system-entry-visibility.ts) with a few short replies and the latest near the end, as the operator's ARC Local chat's latest 50 rows held
 * one text reply on 16 Dec 2026. Neither the opening window of 50 rows (lib/message-window.ts) nor the rest of the
 * opening fetch draws anything more, so the turns above come in only with an older page from the server, which
 * answers `OLDER_PAGE_MS` late, after the reveal.
 */
import type { GatewayClient } from "../src/gateway/client";
import type { ResponseFrame } from "../src/gateway/types";

type Row = Record<string, unknown>;

const SESSION_ID = "session-long-chat";
const LINEAGE = "lineage-long-chat";
/** How late the server answers a page of older rows. */
const OLDER_PAGE_MS = 600;
const START = Date.now() - 6 * 60 * 60_000;

const wire = (seq: number, record: Row): Row => ({ ...record, timestamp: START + seq * 60_000, __playerOne: { id: `row-${seq}`, seq } });
const say = (seq: number, text: string) => wire(seq, { role: "user", content: text });
const reply = (seq: number, text: string) =>
  wire(seq, { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", model: "claude-opus-5-5", provider: "anthropic" });
const quiet = (seq: number) =>
  wire(seq, {
    role: "user",
    content: `[system] sidekick-mode-changed ${seq}`,
    provenance: { kind: "internal_system" },
    playerOneSystem: { type: "sidekick-mode-changed", severity: "info", forwardToModel: false, data: { nodeId: "node-1", mode: "observe" } },
  });

const LINES = [
  "Checked the runner queue; two builds are waiting behind the nightly gate.",
  "The review came back with one small finding, fixed and pushed.",
  "Moved the stale branches to the archive list and told the lead.",
  "The gallery shots are in the task folder, light and dark, at both widths.",
];

/** Where in the quiet tail a short reply stands. */
const SHORT_REPLIES = new Set([0, 75, 160]);

function rows(): Row[] {
  const out: Row[] = [];
  let seq = 0;
  for (let turn = 0; turn < 70; turn += 1) {
    out.push(say((seq += 1), `Turn ${turn + 1}: where does this stand?`));
    out.push(reply((seq += 1), `${LINES[turn % LINES.length]} ${turn % 3 === 0 ? LINES[(turn + 1) % LINES.length] : ""}`.trim()));
  }
  for (let i = 0; i < 250; i += 1) {
    seq += 1;
    if (i === 230) out.push(reply(seq, "The latest reply: everything above is in place, and this sits just above the composer."));
    // Short replies, one where the opening fetch of 175 rows starts, so the older page's quiet rows cannot fold into a
    // row the opening drew on its own, and the page comes in above as a plain insertion.
    else if (SHORT_REPLIES.has(i)) out.push(reply(seq, "Noted."));
    else out.push(quiet(seq));
  }
  return out;
}

export function installLongChatRuntime(gateway: GatewayClient, sessionKey: string): void {
  const all = rows();
  const seqOf = (r: Row) => (r.__playerOne as { seq: number }).seq;
  const latestSeq = seqOf(all[all.length - 1]);
  const page = (params: Record<string, unknown>) => {
    const limit = typeof params.limit === "number" ? params.limit : 175;
    const before = typeof params.before === "number" ? params.before : null;
    const pool = before != null ? all.filter((r) => seqOf(r) < before) : all;
    const selected = pool.slice(-limit);
    const first = selected.length ? seqOf(selected[0]) : null;
    return {
      sessionId: SESSION_ID,
      messages: selected,
      hasMore: first != null && first > 1,
      oldestSeq: first,
      latestSeq,
      totalCount: all.length,
      lineage: LINEAGE,
      throughSeq: latestSeq,
      rev: `${latestSeq}:${all.length}`,
      resetRequired: false,
    };
  };
  gateway.on = () => () => {};
  Object.defineProperty(gateway, "features", {
    value: { methods: ["chat.history.page", "chat.activity", "sessions.messages.subscribe"], events: [] },
  });
  const ok = (method: string, payload: unknown): ResponseFrame => ({ type: "res", id: method, ok: true, payload });
  const original = gateway.request.bind(gateway);
  gateway.request = async (method: string, params: Record<string, unknown> = {}) => {
    switch (method) {
      case "chat.history.page":
        if (typeof params.before === "number") await new Promise((resolve) => window.setTimeout(resolve, OLDER_PAGE_MS));
        return ok(method, page(params));
      case "chat.history":
        return ok(method, { messages: all, status: null, activeRunId: null });
      case "chat.activity":
        return ok(method, {
          status: null,
          activeRunId: null,
          queuedRunPending: false,
          autoContinuationPending: null,
          sessionActivity: { sessionKey, state: "idle", active: false, compacting: false, awaitingUser: false, source: "idle", updatedAt: Date.now() },
        });
      case "sessions.messages.subscribe":
        return ok(method, { subscribed: true });
      case "chat.queue.list":
        return ok(method, { sessionKey, paused: false, pauseReason: null, revision: 0, items: [] });
      default:
        return original(method, params);
    }
  };
}
