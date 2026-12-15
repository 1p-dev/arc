/**
 * A stand-in for the runtime around a mid-turn message that lands just after a reply's text (T-50c00f0f7f3d), for
 * gallery-late-frame.tsx and e2e/late-frame-duplicate.spec.ts.
 *
 * The order is mai's, 23 Nov 2026 (agent:main:aa:2fc3bbe1…, seq 10039 and 10040, 3 ms apart):
 *   the reply streams as cumulative `agent` text frames; its last frame is held, as the gateway's text coalescer holds
 *   text for up to 150 ms (runtime/src/gateway/agent-text-coalescer.ts) and flushes it ahead of agent frames only;
 *   the person sends while the run is going (`chat.send`, a steer);
 *   pi drains it at the reply's end: the reply's durable row, then the message's sequenced row, go out as
 *   `session.message` pushes, which the coalescer does not wait for;
 *   the held text frame arrives `lateMs` later;
 *   the turn goes on: a tool call, a second reply, the end.
 * With `order: "flushed"` the held frame goes out before the pushes instead, the gateway's order since it flushes held
 * text ahead of `session.message` (#194). A shared chat's message (a hosted `a2a` key) comes in through the
 * session-input door (`chat.appendMessage`), which the page does not tag as a steer, and drains the same way.
 * `inject(text)` drains a teammate's message the page never sent (mai, 24 Nov 2026 08:49: a team-chat row 4 ms after
 * the reply's row).
 *
 * `window.__lateFrame` is the control: `turn()` starts the run, and `log` records what was sent and when.
 */
import type { GatewayClient } from "../src/gateway/client";
import type { ResponseFrame } from "../src/gateway/types";

type Row = Record<string, unknown>;
type Handler = (payload: unknown) => void;

export const LATE_FRAME_REPLY =
  "Yes. Our plans and decisions are all in the arc repos now, and Fold's live in its own arc repo.";
const SECOND_REPLY = "Platform's stop is lifted for passing messages, and the sweep is under way.";

export type LateFrameControl = {
  turn(): void;
  inject(text: string): void;
  log: Array<{ at: number; what: string }>;
};

const SESSION_ID = "session-late-frame";
const LINEAGE = "lineage-late-frame";

function row(role: "user" | "assistant", id: string, seq: number, content: unknown[], extra: Row = {}): Row {
  return {
    role,
    content,
    timestamp: Date.now(),
    ...(role === "assistant" ? { model: "claude-opus-5-5", provider: "anthropic" } : {}),
    __playerOne: { id, seq, ...extra },
  };
}
const text = (value: string) => [{ type: "text", text: value }];

export function installLateFrameRuntime(
  gateway: GatewayClient,
  sessionKey: string,
  options: { lateMs: number; order: "held" | "flushed"; teamChatDisplay?: "hide" | "compact" },
): LateFrameControl {
  const log: LateFrameControl["log"] = [];
  const note = (what: string) => log.push({ at: Math.round(performance.now()), what });
  const rows: Row[] = [
    row("user", "u-1", 1, text("Are our plans in private-repo still?")),
  ];
  let seq = 1;
  const nextSeq = () => (seq += 1);
  const subs = new Map<string, Set<Handler>>();
  const runId = "run-late-frame";
  let activity: Record<string, unknown> = idle();
  let turnRunning = false;
  let heldFrame: (() => void) | null = null;
  let queueRevision = 0;
  let queueItems: Array<Record<string, unknown>> = [];
  const queueSnapshot = () => ({
    sessionKey,
    paused: false,
    pauseReason: null,
    revision: queueRevision,
    items: queueItems,
  });

  function idle(): Record<string, unknown> {
    return { sessionKey, state: "idle", active: false, compacting: false, awaitingUser: false, source: "idle", updatedAt: Date.now() };
  }
  const emit = (event: string, payload: unknown) => {
    for (const handler of subs.get(event) ?? []) handler(payload);
  };
  const agent = (stream: string, data: Record<string, unknown>) => emit("agent", { sessionKey, runId, stream, data });
  const push = (message: Row) => {
    const meta = message.__playerOne as { id: string; seq: number };
    rows.push(message);
    note(`push ${message.role} seq ${meta.seq}`);
    emit("session.message", { sessionKey, messageId: meta.id, messageSeq: meta.seq, message });
  };

  function page(params: Record<string, unknown>) {
    const seqOf = (r: Row) => (r.__playerOne as { seq: number }).seq;
    const limit = typeof params.limit === "number" ? params.limit : 100;
    const after = typeof params.after === "number" ? params.after : null;
    const selected = after != null ? rows.filter((r) => seqOf(r) > after).slice(0, limit) : rows.slice(-limit);
    const latestSeq = rows.reduce((max, r) => Math.max(max, seqOf(r)), 0);
    const first = selected.length ? seqOf(selected[0]) : null;
    const last = selected.length ? seqOf(selected[selected.length - 1]) : null;
    return {
      sessionId: SESSION_ID,
      messages: selected,
      hasMore: after != null ? (last ?? after) < latestSeq : first != null && first > 1,
      oldestSeq: first,
      latestSeq,
      totalCount: latestSeq,
      lineage: LINEAGE,
      throughSeq: after != null ? (last ?? after) : latestSeq,
      rev: `${latestSeq}:${rows.length}`,
      resetRequired: false,
    };
  }

  gateway.on = (event: string, handler: Handler) => {
    let handlers = subs.get(event);
    if (!handlers) {
      handlers = new Set();
      subs.set(event, handlers);
    }
    handlers.add(handler);
    return () => {
      handlers?.delete(handler);
    };
  };
  Object.defineProperty(gateway, "features", {
    value: { methods: ["chat.history.page", "chat.activity", "sessions.messages.subscribe"], events: [] },
  });

  const reply = (method: string, payload: unknown): ResponseFrame => ({ type: "res", id: method, ok: true, payload });
  const original = gateway.request.bind(gateway);
  gateway.request = async (method: string, params: Record<string, unknown> = {}) => {
    switch (method) {
      case "chat.history.page":
        return reply(method, page(params));
      case "chat.history":
        return reply(method, { messages: rows, status: null, activeRunId: null });
      case "chat.activity":
        return reply(method, {
          status: activity.active ? "running" : null,
          activeRunId: (activity.activeRunId as string | undefined) ?? null,
          queuedRunPending: false,
          autoContinuationPending: null,
          sessionActivity: activity,
        });
      case "sessions.messages.subscribe":
        return reply(method, { subscribed: true });
      case "chat.queue.list":
        return reply(method, queueSnapshot());
      case "chat.queue.enqueue": {
        const message = String(params.text ?? "");
        const clientMessageId = String(params.idempotencyKey ?? "queued");
        const isHosted = sessionKey.includes(":a2a:");
        const now = Date.now();
        const item = {
          deliveryId: `delivery-${clientMessageId}`,
          idempotencyKey: clientMessageId,
          kind: "message",
          state: isHosted ? "queued" : "steered",
          text: message,
          cancellable: true,
          editable: isHosted,
          agentRead: false,
          createdAt: now,
          updatedAt: now,
        };
        queueRevision += 1;
        queueItems = [...queueItems, item];
        note(`chat.queue.enqueue ${message}`);
        if (turnRunning) window.setTimeout(() => drain(message, clientMessageId), 0);
        return reply(method, { ok: true, item, queue: queueSnapshot() });
      }
      case "chat.send": {
        const message = String(params.message ?? "");
        const clientMessageId = String(params.idempotencyKey ?? "steer");
        note(`chat.send ${message}`);
        if (turnRunning) window.setTimeout(() => drain(message, clientMessageId), 0);
        return reply(method, { runId: clientMessageId });
      }
      case "chat.appendMessage": {
        const message = String(params.message ?? "");
        const clientMessageId = String(params.idempotencyKey ?? "input");
        note(`chat.appendMessage ${message}`);
        if (turnRunning) window.setTimeout(() => drain(message, clientMessageId), 0);
        return reply(method, { ok: true, deliveryId: `delivery-${clientMessageId}`, deliveryStatus: "queued" });
      }
      case "chat.deliveryStatus":
        return reply(method, { status: "processed" });
      case "contacts.operator.get":
        return reply(method, {
          identity: { contactId: "contact-ada", handle: "ada", displayName: "Ada Example", name: "Ada Example" },
          teamChatDisplay: options.teamChatDisplay ?? "show",
        });
      case "chat.abort":
        return reply(method, { aborted: true, cancelled: true });
      default:
        return original(method, params);
    }
  };

  // Pi drains the message at the reply's end: both durable rows, then the coalescer's held frame (or, flushed, the
  // held frame and then the rows).
  function drain(message: string, clientMessageId: string, extra: Row = {}) {
    const sendHeld = () => {
      note("held text frame");
      heldFrame?.();
      heldFrame = null;
    };
    if (options.order === "flushed") sendHeld();
    push(row("assistant", "a-reply", nextSeq(), text(LATE_FRAME_REPLY)));
    push({ ...row("user", "u-steer", nextSeq(), text(message), { clientMessageId }), ...extra });
    if (queueItems.some((item) => item.idempotencyKey === clientMessageId)) {
      queueRevision += 1;
      queueItems = queueItems.filter((item) => item.idempotencyKey !== clientMessageId);
      emit("chat.queue", queueSnapshot());
    }
    if (options.order === "flushed") {
      window.setTimeout(goOn, 4_000);
      return;
    }
    window.setTimeout(() => {
      sendHeld();
      window.setTimeout(goOn, 4_000);
    }, options.lateMs);
  }

  function goOn() {
    note("tool call");
    agent("tool", { phase: "start", name: "teammate", toolCallId: "tool-after-steer", args: {} });
    push(row("assistant", "a-tool", nextSeq(), [
      { type: "tool_use", id: "tool-after-steer", name: "teammate", input: {} },
    ]));
    agent("tool", { phase: "result", name: "teammate", toolCallId: "tool-after-steer", result: { status: "accepted" } });
    window.setTimeout(() => {
      agent("assistant", { text: SECOND_REPLY, delta: SECOND_REPLY });
      push(row("assistant", "a-second", nextSeq(), text(SECOND_REPLY)));
      agent("lifecycle", { phase: "end" });
      activity = idle();
      turnRunning = false;
      emit("sessions.changed", { sessionKey, phase: "end", runId, sessionActivity: activity });
      note("turn end");
    }, 1_000);
  }

  function turn() {
    note("turn start");
    turnRunning = true;
    activity = { ...idle(), state: "running", active: true, source: "active_run", activeRunId: runId };
    agent("lifecycle", { phase: "start" });
    emit("sessions.changed", { sessionKey, phase: "start", runId, sessionActivity: activity });
    const words = LATE_FRAME_REPLY.split(" ");
    let shown = "";
    words.forEach((word, index) => {
      window.setTimeout(() => {
        const next = shown ? `${shown} ${word}` : word;
        const delta = next.slice(shown.length);
        shown = next;
        const frame = () => agent("assistant", { text: next, delta });
        // The last frame is held, as the coalescer holds it, until the drain's pushes have gone out.
        if (index === words.length - 1) heldFrame = frame;
        else frame();
      }, 40 * (index + 1));
    });
  }

  const inject = (message: string) => {
    note(`teammate ${message}`);
    // A team-chat record, so the row folds into the chat's team-chat marker as a teammate's message does.
    drain(message, "teammate:toolu_example", {
      teamChat: {
        threadId: "thread-late-frame",
        fromAgentId: "arc-orchestration-manager",
        fromSessionKey: "agent:arc-orchestration-manager:subagent:late-frame",
        toAgentId: "main",
        toSessionKey: sessionKey,
        deliveryMode: "wake",
        direction: "incoming",
      },
    });
  };
  const control: LateFrameControl = { turn, inject, log };
  (window as unknown as { __lateFrame: LateFrameControl }).__lateFrame = control;
  return control;
}
