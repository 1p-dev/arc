/**
 * A scripted stand-in for the runtime, for the live compaction gallery (gallery-live-compaction.tsx): it answers what
 * the chat's own sync asks (the history pages, the chat's activity, the orchestration feed, `chat.send`,
 * `chat.compact`) and emits what the real runtime emits around a compaction, in the real shapes and order
 * (runtime/src/agents/compaction-activity.ts, compaction-request.ts, gateway/server-methods/chat-compact.ts), over
 * the shell gallery's fake gateway. Nothing here ships; it sits outside the app's entry graph.
 *
 * What a run that only compacts does, and what this plays (the call takes `callMs`, 20 seconds in life, 6 by default):
 *
 *   t = 0         the send is accepted: the `/compact` row is appended, `chat.send` answers `{ runId }`, and
 *                 `sessions.changed` says the chat is queued and active, with `compacting: false`
 *   t = latchMs   the service latches the episode: the chat reads compacting, the orchestration feed carries
 *                 `chat.compaction.start { sessionKey, episodeId, requestSource }`
 *   t = callMs    the call ends: the three durable entries land within a few milliseconds (requested, running, pi's
 *                 boundary, completed), the chat goes idle, the feed carries `chat.compaction.end`, and the command's
 *                 `chat` final follows
 *
 * "Compact now" is `chat.compact`: `started` with the episode, no accepted push and no user row. A press that joins a
 * running turn is `joined_turn`: the turn's own seam makes the call, a compacting frame (carrying the session key)
 * goes out, the entries land mid-reply, and the reply goes on.
 *
 * The runtime gives an episode one id (runtime commit 9e3c3dfc61): the start announces it, the entries carry it, and the
 * chat's activity says which episode is in flight (`compactionEpisodeId`) while it is. That is the default here. Three
 * options play what an older runtime did, or what a tab can meet:
 * - `idsDiffer`: the start announces the run's `:cache-call` id and the entries carry the diagnostic's own, as a runtime
 *   before that commit does (the UI must still draw one card).
 * - `mid`: the page opens in the middle of a compaction no run is in. `named`: the activity names the episode.
 *   `unnamed`: it does not (an older runtime). `open`: it does not, and the entries `requested` and `running` are
 *   already written.
 * - `lose`: the compaction ends with nothing written and its end event is never sent (the chat's activity goes quiet).
 * - `frame`: what the compacting frame a start sends carries, which reaches the tab by push before the polled start:
 *   `id` names the episode on it (the default, as the runtime lane is making it), `bare` names none (the runtime until
 *   then: the card is named by the polled start and remounts once), `none` sends no frame.
 *
 * `window.__liveCompaction` is the control and the record: `emit`, `pushEvent`, the scenarios, and the `log` of what
 * was sent and when, which the spec reads.
 */
import type { GatewayClient } from "../src/gateway/client";
import type { ResponseFrame } from "../src/gateway/types";

type Row = Record<string, unknown>;
type Handler = (payload: unknown) => void;

export type LiveCompactionControl = {
  emit(event: string, payload: unknown): void;
  /** A stand-in turn that streams a reply and is joined by a press at its seam. */
  joinedTurn(): void;
  /** A press of "Compact now": the modal's own call, `chat.compact`, made here as the modal makes it. */
  press(): Promise<void>;
  /** What the runtime was asked and what it sent, in order, on the page's clock (`performance.now()`), as the spec's frames are. */
  log: Array<{ at: number; what: string }>;
  callMs: number;
  latchMs: number;
};

const SESSION_ID = "session-live-compaction";
const LINEAGE = "lineage-live-compaction";

function textRow(role: "user" | "assistant", id: string, seq: number, text: string, extra: Row = {}): Row {
  return {
    role,
    content: [{ type: "text", text }],
    timestamp: Date.now(),
    ...(role === "assistant" ? { model: "claude-sonnet-5-5", provider: "anthropic" } : {}),
    __playerOne: { id, seq, ...extra },
  };
}

function statusRow(state: string, operationId: string, seq: number, extra: Row = {}): Row {
  return {
    role: "system",
    content: `[system] Conversation compaction ${state}.`,
    timestamp: Date.now(),
    playerOneSystem: {
      type: "compaction",
      severity: "info",
      data: { source: "compaction", event: "status", state, operationId, ...extra },
    },
    __playerOne: { id: `status-${operationId}-${state}`, seq },
  };
}

function markerRow(id: string, seq: number): Row {
  return {
    role: "system",
    content: "[Compaction]",
    timestamp: Date.now(),
    __playerOne: { id, seq, kind: "compaction" },
  };
}

export type LiveCompactionOptions = {
  callMs: number;
  latchMs: number;
  idsDiffer?: boolean;
  mid?: "named" | "unnamed" | "open";
  lose?: boolean;
  /** What the compacting frame at a start carries: the episode (the default), no episode (the runtime until the id is on it) or no frame. */
  frame?: "id" | "bare" | "none";
};

/** Makes the gateway answer like the runtime around a compaction, and returns the control the spec drives. */
export function installLiveCompactionRuntime(
  gateway: GatewayClient,
  sessionKey: string,
  options: LiveCompactionOptions,
): LiveCompactionControl {
  const log: LiveCompactionControl["log"] = [];
  const note = (what: string) => log.push({ at: Math.round(performance.now()), what });

  const rows: Row[] = [
    textRow("user", "u-1", 1, "Can you check the studio timetable for Wednesday?"),
    textRow("assistant", "a-1", 2, "Wednesday has a taster at 18:00 and a glazing evening at 19:30. Both have space."),
  ];
  let seq = 2;
  const nextSeq = () => (seq += 1);
  let episode = 0;
  let activity: Record<string, unknown> = idle();
  const subs = new Map<string, Set<Handler>>();
  const queue: Array<{ type: string; entityType: string; entityId: string; payload?: Record<string, unknown> }> = [];
  let cursor = 0;

  function idle(): Record<string, unknown> {
    return { sessionKey, state: "idle", active: false, compacting: false, awaitingUser: false, source: "idle", updatedAt: Date.now() };
  }
  const busy = (over: Record<string, unknown>): Record<string, unknown> => ({
    sessionKey,
    state: "running",
    active: true,
    compacting: false,
    awaitingUser: false,
    source: "active_run",
    updatedAt: Date.now(),
    ...over,
  });
  const emit = (event: string, payload: unknown) => {
    for (const handler of subs.get(event) ?? []) handler(payload);
  };
  const pushEvent = (type: string, payload: Record<string, unknown> = {}) => {
    note(`feed ${type}`);
    queue.push({ type, entityType: type.startsWith("chat.compaction") ? "chat_compaction" : "session", entityId: sessionKey, payload: { sessionKey, ...payload } });
  };
  const sessionChanged = (phase: string, over: Record<string, unknown> = {}) =>
    emit("sessions.changed", { sessionKey, phase, sessionActivity: activity, ...over });

  function page(params: Record<string, unknown>) {
    const seqOf = (row: Row) => (row.__playerOne as { seq: number }).seq;
    const limit = typeof params.limit === "number" ? params.limit : 100;
    const after = typeof params.after === "number" ? params.after : null;
    const selected = after != null ? rows.filter((row) => seqOf(row) > after).slice(0, limit) : rows.slice(-limit);
    const latestSeq = rows.reduce((max, row) => Math.max(max, seqOf(row)), 0);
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

  function activityPayload() {
    return {
      status: activity.active ? "running" : null,
      activeRunId: (activity.activeRunId as string | undefined) ?? null,
      queuedRunPending: false,
      autoContinuationPending: null,
      sessionActivity: activity,
    };
  }

  // What lands when a compaction's call ends: the entries, back to back, as the runtime writes them.
  function openEntries(operationId: string, requestSource: string) {
    rows.push(
      statusRow("requested", operationId, nextSeq(), { requestSource, requestedAt: new Date().toISOString() }),
      statusRow("running", operationId, nextSeq()),
    );
  }

  // `opened`: the episode's `requested` and `running` entries are already written, so only its end lands.
  function landEntries(operationId: string, requestSource: string, opened = false) {
    note("durable entries land");
    if (!opened) openEntries(operationId, requestSource);
    rows.push(
      markerRow(`cmp-${operationId}`, nextSeq()),
      statusRow("completed", operationId, nextSeq(), {
        reportStatus: "persisted",
        reportIndexed: true,
        details: { reductiveness: { sourcePrefixTokens: 170_390, replacementTokens: 2_229, savingsTokens: 168_161 } },
      }),
    );
    pushEvent("session_index.updated", { action: "message" });
  }

  /** The id the start announces and the id the entries carry: one, as the runtime will give it, unless `idsDiffer`. */
  type Ids = { announced: string; durable: string };
  const idsOf = (n: number, runId?: string): Ids => {
    if (options.idsDiffer) return { announced: `run-${n}:cache-call`, durable: `run-${n}:local-${n}` };
    // Inside a turn each compaction call opens its own episode, `<runId>:cache-call-<time>-<token>`.
    const id = runId ? `${runId}:cache-call-${1_700_000_000_000 + n}-k7p2` : `cmp-live-${n}`;
    return { announced: id, durable: id };
  };
  /** What the chat's activity says of the compaction in flight: the episode, once the runtime says which. */
  const inFlight = (ids: Ids, over: Record<string, unknown> = {}) => ({
    compacting: true,
    compactionEpisodeId: ids.announced,
    ...over,
  });

  /**
   * The compacting frame a compaction's start sends: a push that carries the session key (runtime commit 3d6e96acd6), so
   * it reaches the tab before the announced start, which is polled. `frame: "id"` names the episode on it (the runtime
   * lane is putting the id there); `bare` is what it sends until then, no id; `none` sends no frame.
   */
  const startFrame = (runId: string, ids: Ids) => {
    if (options.frame === "none") return;
    note(`frame start ${options.frame === "bare" ? "(no episode)" : ids.announced}`);
    emit("agent", {
      sessionKey,
      runId,
      stream: "compaction",
      data: { phase: "start", ...(options.frame === "bare" ? {} : { episodeId: ids.announced }) },
    });
  };

  function latch(requestSource: string): Ids {
    episode += 1;
    const ids = idsOf(episode);
    note(`latch ${ids.announced}`);
    const runId = `compact-${ids.announced}`;
    activity = busy(inFlight(ids, { activeRunId: runId }));
    // The frame is the first the tab hears, then the polled start. The chat's activity is read, not pushed, at the latch
    // of a compaction no run was in: the tab's own sync reads it, so nothing here names the episode before the frame does.
    startFrame(runId, ids);
    pushEvent("chat.compaction.start", { episodeId: ids.announced, requestSource });
    return ids;
  }

  function finish(ids: Ids, requestSource: string, opened = false) {
    landEntries(ids.durable, requestSource, opened);
    activity = idle();
    pushEvent("chat.compaction.end", { episodeId: ids.announced, completed: true });
    sessionChanged("end");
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
    value: { methods: ["chat.history.page", "chat.activity", "orchestration.events.since"], events: [] },
  });

  const reply = (method: string, payload: unknown): ResponseFrame => ({ type: "res", id: method, ok: true, payload });
  const fail = (method: string, message: string): ResponseFrame => ({ type: "res", id: method, ok: false, error: { code: "unavailable", message } } as ResponseFrame);
  const original = gateway.request.bind(gateway);
  let turnRunning = false;

  gateway.request = async (method: string, params: Record<string, unknown> = {}) => {
    switch (method) {
      case "chat.history.page":
        return reply(method, page(params));
      case "chat.history":
        return reply(method, { messages: rows, status: null, activeRunId: null });
      case "chat.activity":
        return reply(method, activityPayload());
      case "sessions.messages.subscribe":
        return fail(method, "method unavailable");
      case "orchestration.events.cursor":
        return reply(method, { cursor });
      case "orchestration.events.since": {
        const events = queue.splice(0).map((event) => ({
          seq: ++cursor,
          scopeKey: `chat:${sessionKey}`,
          createdAt: new Date().toISOString(),
          ...event,
        }));
        return reply(method, { events, nextCursor: cursor });
      }
      case "chat.send": {
        const text = String(params.message ?? "");
        note(`chat.send ${text}`);
        const runId = String(params.idempotencyKey ?? "run-send");
        const row = textRow("user", `u-${nextSeq()}`, seq, text, { clientMessageId: params.idempotencyKey });
        rows.push(row);
        if (/^\s*\/compact(?:\s|$)/i.test(text)) {
          // The command is accepted at once and compacts after it.
          activity = busy({ state: "queued", source: "queued", activeRunId: runId });
          window.setTimeout(() => {
            sessionChanged("accepted", { runId });
          }, 0);
          window.setTimeout(() => {
            const ids = latch("user");
            window.setTimeout(() => {
              finish(ids, "user");
              note("chat final");
              emit("chat", { sessionKey, runId, state: "final" });
            }, options.callMs);
          }, options.latchMs);
        }
        return reply(method, { runId });
      }
      case "chat.compact": {
        note("chat.compact");
        if (turnRunning) {
          // A turn is running: its own seam makes the call.
          return reply(method, { ok: true, key: sessionKey, status: "joined_turn" });
        }
        const ids = latch("user");
        window.setTimeout(() => finish(ids, "user"), options.callMs);
        return reply(method, { ok: true, key: sessionKey, status: "started", episodeId: ids.announced });
      }
      case "chat.abort":
        return reply(method, { aborted: true, cancelled: true });
      default:
        return original(method, params);
    }
  };

  // A turn that streams a reply, is joined by a press, compacts at its seam, and goes on.
  function joinedTurn() {
    note("turn start");
    turnRunning = true;
    const runId = "run-turn-1";
    const first = "Checking the studio timetable and the booking notes for Wednesday. ";
    const second = "The taster is held for two people under the name Ada, and payment is on the day. ";
    const third = "That is everything I found, and nothing is left open for Wednesday.";
    activity = busy({ activeRunId: runId });
    emit("agent", { sessionKey, runId, stream: "lifecycle", data: { phase: "start" } });
    sessionChanged("start", { runId });
    let text = "";
    const stream = (chunk: string, done: () => void) => {
      const words = chunk.split(/(?<= )/);
      let index = 0;
      const timer = window.setInterval(() => {
        const delta = words[index++] ?? "";
        text += delta;
        emit("agent", { sessionKey, runId, stream: "assistant", data: { text, delta } });
        if (index >= words.length) {
          window.clearInterval(timer);
          done();
        }
      }, 60);
    };
    stream(first, () => {
      window.setTimeout(() => {
        // The seam: the turn's compaction, a frame that carries the session key, and the announced start.
        note("seam");
        const ids = idsOf(++episode, runId);
        activity = busy(inFlight(ids, { activeRunId: runId }));
        startFrame(runId, ids);
        pushEvent("chat.compaction.start", { episodeId: ids.announced, requestSource: "user" });
        sessionChanged("update", { runId });
        window.setTimeout(() => {
          // The call ends: the reply so far is durable, then the compaction's entries, and the reply resumes.
          rows.push(textRow("assistant", "a-turn-1", nextSeq(), text));
          landEntries(ids.durable, "user");
          activity = busy({ activeRunId: runId });
          emit("agent", { sessionKey, runId, stream: "compaction", data: { phase: "end", completed: true } });
          pushEvent("chat.compaction.end", { episodeId: ids.announced, completed: true });
          sessionChanged("update", { runId });
          text = "";
          stream(`${second}${third}`, () => {
            rows.push(textRow("assistant", "a-turn-2", nextSeq(), text));
            turnRunning = false;
            activity = idle();
            emit("agent", { sessionKey, runId, stream: "lifecycle", data: { phase: "end" } });
            sessionChanged("end", { runId });
            pushEvent("session_index.updated", { action: "message" });
            note("turn end");
          });
        }, options.callMs);
      }, 300);
    });
  }

  // A page opened in the middle of a compaction no run is in (Compact now, idle, end of turn): the chat's activity says it
  // is compacting with the chat inactive, and the compaction ends `callMs` from the page's load.
  if (options.mid) {
    episode += 1;
    const ids = idsOf(episode);
    const opened = options.mid === "open";
    activity = { ...idle(), compacting: true, ...(options.mid === "named" ? { compactionEpisodeId: ids.announced } : {}) };
    note(`mid ${ids.announced}`);
    if (opened) openEntries(ids.durable, "auto");
    window.setTimeout(() => {
      if (options.lose) {
        // Nothing written and no end event: only the chat's activity says it is over.
        note("compaction ends, nothing written");
        activity = idle();
        return;
      }
      finish(ids, "auto", opened);
    }, options.callMs);
  }

  const press = async () => {
    await gateway.request("chat.compact", { sessionKey });
  };
  const control: LiveCompactionControl = { emit, joinedTurn, press, log, callMs: options.callMs, latchMs: options.latchMs };
  (window as unknown as { __liveCompaction: LiveCompactionControl }).__liveCompaction = control;
  return control;
}
