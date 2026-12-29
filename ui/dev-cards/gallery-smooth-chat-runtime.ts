/**
 * A stand-in for the runtime under the smooth chat's test page (gallery-smooth-chat.tsx): one conversation, told in
 * scenes a script plays one at a time. The replies arrive in steps of about 150 ms, as the gateway sends them. A queued
 * message joins as the runtime joins it: the queue's row goes at once and the bubble comes with a push that has no
 * transcript number, which the page holds until it has read the chat again.
 */
import type { GatewayClient } from "../src/gateway/client";
import type { ResponseFrame } from "../src/gateway/types";

type Row = Record<string, unknown>;
type Handler = (payload: unknown) => void;

export type Scene = "first" | "take-on" | "take-on-answered" | "approval" | "long" | "queue" | "join" | "parts" | "approval-2" | "last" | "ask" | "list" | "list-replaced" | "two-lists" | "two-lists-replaced" | "short-rows" | "tall-card" | "tall-card-gone" | "reading" | "reading-list" | "reading-under-list" | "list-above-moves" | "ends-with-list" | "reading-after-list" | "first-row-moves-list" | "stopped-saved" | "stopped-saved-later" | "stopped-never-saved" | "stopped-after-step" | "stopped-after-step-short" | "stopped-by-hand";
export type SmoothChatControl = { play(scene: Scene): Promise<void> };

const RUN = "run-smooth";
const STEP_MS = 150;
const LETTERS_PER_SECOND = 190;
const OLDER_PAGE_MS = 600;

const FIRST =
  "I've got the month so far, 21 trading days up to last night. Saturdays are well ahead of everything else and Mondays are the quietest. Two days are missing their closing totals, so I'd like to run the report script to fill those in before I give you a plan.";
const LONG =
  "That filled both gaps. Average takings by day this month:\n\n- Monday: 412, the quietest day by some way\n- Wednesday: 538, with most of it after four o'clock\n- Friday: 803, and the queue is longest from five to seven\n- Saturday: 1,126, steady from ten until you close\n\nFor January I'd keep two people on Friday evenings and all day Saturday, and one person for the rest of the week. That saves about nine hours a week against December.";
const PICTURE = "/dev-cards/gallery-smooth-chat-picture.svg";
const PARTS = `Here it is as a table, the sum I used and the chart.\n\n| Day | Takings |\n|---|---|\n| Friday | 803 |\n| Saturday | 1,126 |\n\n\`\`\`js\nconst week = days.reduce((sum, day) => sum + day.takings, 0);\nconst average = week / days.length;\n\`\`\`\n\n![Takings by day](${PICTURE})\n\nThe chart leaves out the two days that were filled in.`;
const LAST =
  "Yes, I'll look at those next. Two payments on Friday have the same card, the same amount and are one minute apart, so the second does look like a repeat. I'll draft a refund for you to check.";
const READING_WORDS =
  "The takings follow the same shape each week, so what matters is who is in at the busy hours and how long the queue gets before somebody opens the second till. A short shift in the late afternoon covers most of it, and the rest can wait until the shop is closed.";
/** Longer than any view, each part with its own number, so a reader inside it can be followed. */
const reading = (mark: string) => Array.from({ length: 24 }, (_, i) => `${mark}Point ${i + 1}. ${READING_WORDS}`);
export const QUEUED = "Can you also check Friday's card payments? Two of them looked like the same customer paying twice for one order.";

export function installSmoothChatRuntime(gateway: GatewayClient, sessionKey: string, options: { older: number }): SmoothChatControl {
  const rows: Row[] = [];
  const subs = new Map<string, Set<Handler>>();
  let running = false;
  let queueRevision = 1;
  let queued: Row[] = [];

  const add = (role: string, text: string, extra: Row = {}): Row => {
    const seq = rows.length + 1;
    const row = {
      role,
      content: [{ type: "text", text }],
      timestamp: Date.now(),
      ...(role === "assistant" ? { model: "claude-opus-5-6", provider: "anthropic", stopReason: "stop" } : {}),
      ...extra,
      __playerOne: { id: `row-${seq}`, seq },
    };
    rows.push(row);
    return row;
  };
  for (let turn = 0; turn < options.older; turn += 1) {
    add("user", `Day ${turn + 1}: how did we do?`);
    add("assistant", `Day ${turn + 1} came to ${400 + ((turn * 37) % 600)}. ${turn % 3 === 0 ? "That is a little under the same day last month, and most of it came in after lunch." : ""}`);
  }
  add("user", "Morning. Could you look at how December is going?");
  add("assistant", "Morning. The till reports are in the usual folder, so I can read them straight from there.");
  add("user", "How are takings looking this month, and who should I have in for January?");

  const seqOf = (row: Row) => (row.__playerOne as { seq: number }).seq;
  const emit = (event: string, payload: unknown) => {
    for (const handler of subs.get(event) ?? []) handler(payload);
  };
  const activity = () => ({
    sessionKey,
    state: running ? "running" : "idle",
    active: running,
    compacting: false,
    awaitingUser: false,
    source: running ? "active_run" : "idle",
    updatedAt: Date.now(),
    ...(running ? { activeRunId: RUN } : {}),
  });
  const wait = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));
  const queue = () => ({ sessionKey, paused: false, pauseReason: null, revision: queueRevision, items: queued });

  function page(params: Record<string, unknown>) {
    const limit = typeof params.limit === "number" ? params.limit : 100;
    const after = typeof params.after === "number" ? params.after : null;
    const before = typeof params.before === "number" ? params.before : null;
    const pool = before === null ? rows : rows.filter((row) => seqOf(row) < before);
    const selected = after === null ? pool.slice(-limit) : rows.filter((row) => seqOf(row) > after).slice(0, limit);
    const first = selected.length > 0 ? seqOf(selected[0]) : null;
    const last = selected.length > 0 ? seqOf(selected[selected.length - 1]) : null;
    return {
      sessionId: "session-smooth",
      messages: selected,
      hasMore: after === null ? first !== null && first > 1 : (last ?? after) < rows.length,
      oldestSeq: first,
      latestSeq: rows.length,
      totalCount: rows.length,
      lineage: "lineage-smooth",
      throughSeq: after === null ? rows.length : (last ?? after),
      rev: `${rows.length}:${rows.length}`,
      resetRequired: false,
    };
  }

  /** What `todo.get` answers: each list as its last call left it, the unnamed one under "". */
  const lists = new Map<string, Row>();
  gateway.on = (event: string, handler: Handler) => {
    const handlers = subs.get(event) ?? new Set<Handler>();
    subs.set(event, handlers.add(handler));
    return () => void handlers.delete(handler);
  };
  Object.defineProperty(gateway, "features", {
    value: { methods: ["chat.history.page", "chat.activity", "sessions.messages.subscribe"], events: [] },
  });
  const ok = (method: string, payload: unknown): ResponseFrame => ({ type: "res", id: method, ok: true, payload });
  const original = gateway.request.bind(gateway);
  gateway.request = async (method: string, params: Record<string, unknown> = {}) => {
    switch (method) {
      case "chat.history.page":
        if (typeof params.before === "number") await wait(OLDER_PAGE_MS);
        return ok(method, page(params));
      case "chat.history":
        return ok(method, { messages: rows, status: null, activeRunId: null });
      case "chat.activity":
        return ok(method, { status: running ? "running" : null, activeRunId: running ? RUN : null, queuedRunPending: false, autoContinuationPending: null, sessionActivity: activity() });
      case "sessions.messages.subscribe":
        return ok(method, { subscribed: true });
      case "chat.queue.list":
        return ok(method, queue());
      case "todo.get":
        return ok(method, lists.get(typeof params.list === "string" ? params.list : "") ?? { status: "ok", revision: 0, updatedAt: null, items: [] });
      case "exec.approval.list":
        return ok(method, { approvals: [] });
      case "chat.abort":
        await wait(30);
        onAbort?.();
        return ok(method, { ok: true, aborted: true });
      case "exec.approval.resolve":
        return ok(method, {});
      default:
        return original(method, params);
    }
  };

  /** `quick`: this much of the text comes ten times as fast, to have a long reply on screen soon. */
  async function reply(text: string, quick = 0, writeDown: () => void = () => void add("assistant", text)) {
    await write(text, quick);
    await wait(500);
    writeDown();
    ended();
    await wait(700);
  }
  const ended = () => {
    running = false;
    emit("agent", { sessionKey, runId: RUN, stream: "lifecycle", data: { phase: "end" } });
    emit("sessions.changed", { sessionKey, phase: "end", runId: RUN, sessionActivity: activity() });
  };
  async function write(text: string, quick: number) {
    running = true;
    emit("agent", { sessionKey, runId: RUN, stream: "lifecycle", data: { phase: "start" } });
    emit("sessions.changed", { sessionKey, phase: "start", runId: RUN, sessionActivity: activity() });
    await wait(900);
    const step = Math.floor((LETTERS_PER_SECOND * STEP_MS) / 1000);
    for (let from = 0; from < text.length; ) {
      const at = from + (from < quick ? step * 10 : step);
      emit("agent", { sessionKey, runId: RUN, stream: "assistant", data: { text: text.slice(0, at), delta: text.slice(from, at) } });
      from = at;
      await wait(STEP_MS);
    }
  }
  /**
   * A long reply that is stopped at its twentieth point. As in the gateway, the page hears of the stop first; the words
   * so far are written down as a stopped attempt, `savedAfter` ms later, with the gateway's own copy and the notice, and
   * pushed. Null: only the notice is written. `byHand`: the page itself asks for the stop (`chat.abort`), and the reply
   * goes on until it does. `points`: how long the reply is; a short one is written at the usual pace.
   */
  let onAbort: (() => void) | null = null;
  async function stopped(savedAfter: number | null, byHand = false, points = 20) {
    const text = reading("").slice(0, points).join("\n\n");
    const asked = new Promise<void>((resolve) => (onAbort = resolve));
    await write(text, points < 20 ? 0 : 4600);
    if (byHand) await asked;
    onAbort = null;
    const save = () => [
      ...(savedAfter === null
        ? []
        : [
            add("assistant", text, { stopReason: "aborted" }),
            add("assistant", text, { playerOneAbort: { aborted: true, origin: "rpc", runId: RUN } }),
          ]),
      add("assistant", "[Response interrupted by user]", {
        playerOneSystem: { type: "abort", severity: "info", data: { reason: "user_stop", interruptedAt: Date.now() } },
      }),
    ];
    const saved = savedAfter === 0 ? save() : null;
    running = false;
    emit("chat", { sessionKey, runId: RUN, state: "aborted", stopReason: "rpc", abortReason: "user_stop" });
    if (!saved) await wait(savedAfter ?? 150);
    for (const row of saved ?? save()) push(row);
    ended();
    await wait(700);
  }
  const push = (row: Row, numbered = true) => {
    const { id, seq } = row.__playerOne as { id: string; seq: number };
    emit("session.message", { sessionKey, messageId: id, message: numbered ? row : { ...row, __playerOne: { ...(row.__playerOne as Row), seq: undefined } }, ...(numbered ? { messageSeq: seq } : {}) });
  };
  const approval = {
    command: "python3 scripts/report.py --month 12 --fill-gaps",
    agentId: "main",
    sessionKey,
    host: "gateway",
    security: "allowlist",
    resolvedPath: "/usr/bin/python3",
    programs: ["python3"],
  };
  const ask = async (id: string) => {
    push(
      add("system", "[system] exec-approval", {
        playerOneSystem: { type: "exec-approval", severity: "warn", data: { source: "exec-approval", event: "requested", approvalId: id, expiresAtMs: Date.now() + 1_800_000, ...approval } },
      }),
    );
    await wait(700);
  };
  /** The agent works on a list, `done` of its lines finished, short enough for the text above to stay in view: the call's row, then its result's, as they are written. */
  const work = async (list: string | null, done: number, land: (row: Row) => void = push, words = "") => {
    const revision = Number(lists.get(list ?? "")?.revision ?? 0) + 1;
    const items = ["Read the till reports", "Fill the two gaps", "Draft the January rota"].map(
      (text, i) => ({ id: `item-${i}`, text, status: i < done ? "completed" : i === done ? "in_progress" : "pending" }),
    );
    const state = { status: "ok", action: "edit", ...(list ? { list } : {}), revision, updatedAt: Date.now(), items };
    lists.set(list ?? "", state);
    const id = `todo-${list ?? "unnamed"}-${revision}`;
    land(add("assistant", "", { content: [...(words ? [{ type: "text", text: words }] : []), { type: "toolCall", id, name: "todo", arguments: { action: "edit", ...(list ? { list } : {}) } }] }));
    land(add("toolResult", "", { toolCallId: id, toolName: "todo", content: [{ type: "text", text: JSON.stringify(state) }] }));
    await wait(700);
  };
  const say = async (role: string, text: string) => {
    push(add(role, text));
    await wait(700);
  };
  const stoppedAfterStep = async (points: number) => {
    running = true;
    emit("agent", { sessionKey, runId: RUN, stream: "lifecycle", data: { phase: "start" } });
    emit("sessions.changed", { sessionKey, phase: "start", runId: RUN, sessionActivity: activity() });
    push(add("assistant", "", { content: [{ type: "text", text: "I'll read the reports first." }, { type: "toolCall", id: "step-1", name: "exec", arguments: { command: "cat reports/december.csv" } }], stopReason: "toolUse" }));
    push(add("toolResult", "", { toolCallId: "step-1", toolName: "exec", content: [{ type: "text", text: "21 rows" }] }));
    await wait(700);
    await stopped(150, false, points);
  };
  const SCENES: Record<Scene, () => Promise<void>> = {
    first: () => reply(FIRST),
    "take-on": async () => {
      emit("exec.approval.requested", { id: "take-on-1", request: { ...approval, openCommand: true }, createdAtMs: Date.now(), expiresAtMs: Date.now() + 1_800_000 });
      await wait(700);
    },
    "take-on-answered": async () => {
      emit("exec.approval.resolved", { id: "take-on-1", decision: "allow-once" });
      await wait(700);
    },
    approval: () => ask("approval-1"),
    "approval-2": () => ask("approval-2"),
    long: () => reply(LONG),
    queue: async () => {
      queueRevision += 1;
      queued = [{ deliveryId: "delivery-1", idempotencyKey: "queued-1", kind: "message", state: "queued", text: QUEUED, cancellable: true, editable: true, agentRead: false, createdAt: Date.now(), updatedAt: Date.now() }];
      // As on a send: the same rows in the answer and again in the push.
      emit("chat.queue", queue());
      await wait(80);
      emit("chat.queue", { ...queue(), items: queued.map((item) => ({ ...item })) });
      await wait(620);
    },
    join: async () => {
      const row = add("user", QUEUED);
      (row.__playerOne as Row).clientMessageId = "queued-1";
      push(row, false);
      queueRevision += 1;
      queued = [];
      emit("chat.queue", queue());
      await wait(1000);
    },
    parts: () => reply(PARTS),
    last: () => reply(LAST),
    reading: () => reply(reading("").join("\n\n"), 4600),
    "reading-list": () => reply(reading("- ").join("\n"), 4600),
    // A reply still running whose list stands above a long text; the list's next call takes it out from there.
    "reading-under-list": async () => {
      await say("user", "And the stock count?");
      running = true;
      emit("agent", { sessionKey, runId: RUN, stream: "lifecycle", data: { phase: "start" } });
      emit("sessions.changed", { sessionKey, phase: "start", runId: RUN, sessionActivity: activity() });
      await say("assistant", "I'll keep a list for that one.");
      await work("Stock", 1);
      await say("assistant", reading("").join("\n\n"));
    },
    // The list above the long text gets its next call in the same moment as the running reply is written down.
    "ends-with-list": async () => {
      await say("user", "And the stock count?");
      await say("assistant", "I'll keep a list for that one.");
      await work("Stock", 1);
      await reply(reading("").join("\n\n"), 4600, () => {
        add("assistant", reading("").join("\n\n"));
        void work("Stock", 2, () => {});
      });
    },
    // A list in the reply before; the running reply's first saved row, which gives it another id, has the list's next call.
    "reading-after-list": async () => {
      await say("user", "And the stock count?");
      await work("Stock", 1);
      await say("user", "And how were the takings?");
      await write(reading("").join("\n\n"), 4600);
      await wait(1500);
    },
    "first-row-moves-list": async () => {
      await work("Stock", 2, push, reading("").join("\n\n"));
      ended();
      await wait(700);
    },
    "stopped-saved": () => stopped(0),
    "stopped-saved-later": () => stopped(150),
    "stopped-never-saved": () => stopped(null),
    // The usual shape of an agent's reply: a step first, then the words.
    "stopped-after-step": () => stoppedAfterStep(20),
    // Short enough for the step's card to stay near the view as the words leave it.
    "stopped-after-step-short": () => stoppedAfterStep(3),
    "stopped-by-hand": () => stopped(150, true),
    "list-above-moves": async () => {
      await work("Stock", 2);
      running = false;
      emit("agent", { sessionKey, runId: RUN, stream: "lifecycle", data: { phase: "end" } });
      emit("sessions.changed", { sessionKey, phase: "end", runId: RUN, sessionActivity: activity() });
      await wait(700);
    },
    list: async () => {
      await say("user", "Can you keep a list while you do that?");
      await say("assistant", "Yes. This is what I have so far, and I'll tick each line off as I go.");
      await work(null, 1);
      await say("assistant", "The till reports are read, and the two gaps are next.");
    },
    // The newest call of a list is the one that draws: the old one goes from the middle of the reply, the new one ends it.
    "list-replaced": () => work(null, 2),
    "two-lists": async () => {
      await say("user", "And one for the rota, please.");
      await say("assistant", "Here are both lists, the takings first.");
      // Words between the two: side by side, the rule the new list brings makes the reply a part longer.
      await work("Takings", 1);
      await say("assistant", "The rota needs the takings first, so it waits a little.");
      await work("Rota", 0);
      await say("assistant", "I'll start with the takings.");
    },
    "two-lists-replaced": () => work("Takings", 2),
    "short-rows": async () => {
      for (let day = 1; day <= 6; day += 1) {
        push(add("user", `And day ${day}?`));
        push(add("assistant", `Day ${day} was quiet.`));
      }
      await wait(700);
    },
    // Tall, so that several short rows come down into view from above it as it goes.
    "tall-card": async () => {
      const command = Array.from({ length: 14 }, (_, i) => `Read the till report for week ${i + 1}`).join("\n");
      emit("exec.approval.requested", { id: "take-on-2", request: { ...approval, command, openCommand: true }, createdAtMs: Date.now(), expiresAtMs: Date.now() + 1_800_000 });
      // After 1.5 s the card gains a line that asks to scroll to its end (useCommandSeen.ts), and grows by it.
      await wait(2200);
    },
    "tall-card-gone": async () => {
      emit("exec.approval.resolved", { id: "take-on-2", decision: "allow-once" });
      await wait(700);
    },
    ask: async () => {
      push(add("user", "One more thing: how did the first week go?"));
      await wait(700);
    },
  };
  return { play: (scene) => SCENES[scene]() };
}
