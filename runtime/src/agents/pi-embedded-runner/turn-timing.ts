// G1 patch: per-turn latency instrumentation, enabled via PLAYER_ONE_TURN_TIMING=1.
// Off by default; every entry point is a single env test when disabled.
//
// Logs one `[turn-timing]` line per pipeline stage so a "delay before the
// response starts" can be attributed from the runtime journal:
//
//   gateway-entry->run-enqueued  chat.send handler work (validation,
//                                attachments, session entry load) until the
//                                embedded run is enqueued on its lanes
//   lane-wait                    time queued behind other runs on the
//                                session/global command lanes
//   session-repair               pre-load transcript repair scan duration, mode
//                                (hit, incremental, full), and bytes scanned
//   session-load                 transcript prewarm + SessionManager.open
//   llm-request->first-event     provider request to first stream event
//                                (true time-to-first-token)
//
// The team-orchestration plugin logs the complementary stages (prompt-build
// hook phases, llm_input->llm_output round-trip) under the same
// `[turn-timing]` prefix and the same env flag.
//
// State lives on globalThis keyed by session key: the marks are written from
// the runtime method handler and read from the embedded runner, which are
// different modules in the same process.

import type { StreamFn } from "@earendil-works/pi-agent-core";
import { log } from "./logger.js";

type TurnTimingMarks = {
  /** Date.now() when the runtime chat.send handler started. */
  gatewayEntryAt?: number;
  /** Date.now() when runEmbeddedPiAgent was called (about to enqueue). */
  runEnqueuedAt?: number;
};

const MAX_ENTRIES = 200;

export function turnTimingEnabled(): boolean {
  const raw = process.env.PLAYER_ONE_TURN_TIMING?.trim() ?? "";
  return /^(1|true|yes|on)$/i.test(raw);
}

function getMarks(): Map<string, TurnTimingMarks> {
  const g = globalThis as Record<string, unknown>;
  let m = g.__playerOneTurnTimingMarks as Map<string, TurnTimingMarks> | undefined;
  if (!m) {
    m = new Map();
    g.__playerOneTurnTimingMarks = m;
  }
  return m;
}

function entryFor(sessionKey: string): TurnTimingMarks {
  const m = getMarks();
  let e = m.get(sessionKey);
  if (!e) {
    // Bound the map: turns that never reach the runner (validation failures,
    // aborts) would otherwise accumulate for the life of the runtime.
    if (m.size >= MAX_ENTRIES) {
      const oldest = m.keys().next().value;
      if (oldest !== undefined) {
        m.delete(oldest);
      }
    }
    e = {};
    m.set(sessionKey, e);
  }
  return e;
}

/** Short session tag for log lines (tail of the session key). */
function sessionTag(sessionKey: string | undefined): string {
  const s = sessionKey ?? "";
  return s.length > 28 ? `…${s.slice(-28)}` : s;
}

/** Mark the start of runtime turn processing (chat.send handler entry). */
export function markGatewayEntry(sessionKey: string | undefined): void {
  if (!turnTimingEnabled() || !sessionKey) {
    return;
  }
  entryFor(sessionKey).gatewayEntryAt = Date.now();
}

/**
 * Drop a gateway-entry mark whose message started no run of its own: one that joined the session's running turn (a
 * mid-turn steer, withdrawn or drained). Left in place, it was read by the session's next run as that run's own, so the
 * turn after a steer logged the time since the steer's send (roll 133 on mai: 35,019 ms and 115,868 ms for turns that
 * started within a second).
 */
export function dropGatewayEntry(sessionKey: string | undefined): void {
  if (!turnTimingEnabled() || !sessionKey) {
    return;
  }
  const e = getMarks().get(sessionKey);
  if (e) {
    delete e.gatewayEntryAt;
  }
}

/** Re-key a gateway-entry mark once the canonical session key is known. */
export function aliasGatewayEntry(rawKey: string | undefined, canonicalKey: string | undefined): void {
  if (!turnTimingEnabled() || !rawKey || !canonicalKey || rawKey === canonicalKey) {
    return;
  }
  const m = getMarks();
  const e = m.get(rawKey);
  if (e) {
    m.delete(rawKey);
    m.set(canonicalKey, e);
  }
}

/** Mark the embedded run about to enqueue on its lanes; logs runtime-side prep time. */
export function markRunEnqueued(sessionKey: string | undefined): void {
  if (!turnTimingEnabled() || !sessionKey) {
    return;
  }
  const e = entryFor(sessionKey);
  e.runEnqueuedAt = Date.now();
  if (e.gatewayEntryAt !== undefined) {
    log.info(
      `[turn-timing] session=${sessionTag(sessionKey)} gateway-entry->run-enqueued=${e.runEnqueuedAt - e.gatewayEntryAt}ms`,
    );
  }
}

/** Lane lock acquired: the run is actually starting. Logs queue wait. */
export function markLaneAcquired(sessionKey: string | undefined): void {
  if (!turnTimingEnabled() || !sessionKey) {
    return;
  }
  const m = getMarks();
  const e = m.get(sessionKey);
  const now = Date.now();
  const laneWait = e?.runEnqueuedAt !== undefined ? now - e.runEnqueuedAt : undefined;
  const sinceEntry = e?.gatewayEntryAt !== undefined ? now - e.gatewayEntryAt : undefined;
  log.info(
    `[turn-timing] session=${sessionTag(sessionKey)} lane-wait=${laneWait ?? "-"}ms` +
      (sinceEntry !== undefined ? ` since-gateway-entry=${sinceEntry}ms` : ""),
  );
  m.delete(sessionKey);
}

/** Report the pre-load transcript repair scan duration, mode, and bytes scanned. */
export function recordSessionRepair(
  sessionKey: string | undefined,
  stats: { mode: "hit" | "incremental" | "full"; bytesScanned: number; durationMs: number },
): void {
  if (!turnTimingEnabled()) {
    return;
  }
  log.info(
    `[turn-timing] session=${sessionTag(sessionKey)} session-repair=${stats.durationMs}ms mode=${stats.mode} bytes=${stats.bytesScanned}`,
  );
}

/** Report the transcript load duration (prewarm + SessionManager.open). */
export function recordSessionLoad(sessionKey: string | undefined, ms: number): void {
  if (!turnTimingEnabled()) {
    return;
  }
  log.info(`[turn-timing] session=${sessionTag(sessionKey)} session-load=${ms}ms`);
}

/**
 * Wrap a StreamFn so every provider call logs the time from request start to
 * the first stream event (time-to-first-token). Applied outermost in the
 * streamFn wrapper chain so the measurement starts closest to the actual
 * provider invocation.
 */
export function wrapStreamFnTurnTiming(baseFn: StreamFn, sessionKey: string | undefined): StreamFn {
  if (!turnTimingEnabled()) {
    return baseFn;
  }
  const tag = sessionTag(sessionKey);
  return (model, context, options) => {
    const requestAt = Date.now();
    const maybeStream = baseFn(model, context, options);
    const instrument = (stream: StreamLike) => instrumentFirstEvent(stream, requestAt, tag);
    if (maybeStream && typeof maybeStream === "object" && "then" in maybeStream) {
      return Promise.resolve(maybeStream).then(instrument);
    }
    return instrument(maybeStream);
  };
}

type StreamLike = Awaited<ReturnType<StreamFn>>;

// Event types that carry actual model output. The bare "start" event is
// emitted by the stream machinery before any provider bytes arrive, so
// first-event is "stream started" while first-token is the real TTFT.
const CONTENT_EVENT_RE = /^(text|thinking|toolcall)_/;

function instrumentFirstEvent<T extends StreamLike>(stream: T, requestAt: number, tag: string): T {
  let eventLogged = false;
  let tokenLogged = false;
  const originalAsyncIterator = stream[Symbol.asyncIterator].bind(stream);
  (stream as { [Symbol.asyncIterator]: typeof originalAsyncIterator })[Symbol.asyncIterator] = function () {
    const iterator = originalAsyncIterator();
    return {
      async next() {
        const result = await iterator.next();
        if (!result.done && result.value && (!eventLogged || !tokenLogged)) {
          if (!eventLogged) {
            eventLogged = true;
            log.info(`[turn-timing] session=${tag} llm-request->first-event=${Date.now() - requestAt}ms`);
          }
          const type = (result.value as { type?: unknown }).type;
          if (!tokenLogged && typeof type === "string" && CONTENT_EVENT_RE.test(type)) {
            tokenLogged = true;
            log.info(`[turn-timing] session=${tag} llm-request->first-token=${Date.now() - requestAt}ms`);
          }
        }
        return result;
      },
      async return(value?: unknown) {
        return iterator.return?.(value) ?? { done: true as const, value: undefined };
      },
      async throw(error?: unknown) {
        return iterator.throw?.(error) ?? { done: true as const, value: undefined };
      },
    };
  };
  return stream;
}
