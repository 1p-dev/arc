// Per-turn timing instrumentation (opt-in via PLAYER_ONE_TURN_TIMING=1).
//
// Answers "where does the time go between sending a message and the response
// starting?" by logging one breakdown line per turn:
//
//   [turn-timing] agent=main session=…webchat:dm:abc tools-phase=4ms
//     context-phase=62ms hook-end->llm_input=310ms
//   [turn-timing] agent=main session=…webchat:dm:abc provider=18ms total=394ms
//
// The complementary stages -- runtime entry, lane wait, session load, true
// time-to-first-token -- are in turn-timing.ts beside this file, under the same
// [turn-timing] prefix. That one also honours PLAYER_ONE_TURN_TIMING; this one
// reads PLAYER_ONE_TURN_TIMING only, which is the flag its call sites have always
// used.
//
// Stage boundaries (all hook-visible; core work before the tools phase --
// session lock, transcript JSONL load -- is NOT visible here and shows up as
// missing time between the user's send and the first line):
//   - tools-phase / context-phase: our before_prompt_build hook, both phases.
//   - hook-end->llm_input: Player One core assembling history + messages after
//     our hook returns, until the llm_input hook fires (request is about to
//     go to the provider).
//   - provider: llm_input -> llm_output, i.e. the full provider round-trip
//     INCLUDING streaming to completion — not time-to-first-token.
//
// Continuation LLM calls within the same run (tool-call loops) have no
// prompt-build marks; they log only their provider round-trip.
//
// State lives on globalThis because the module is evaluated more than once per
// process (hook ctx vs runtime ctx) -- same pattern as the boot profiler.
// Off by default: every entry point checks the env flag first, so production
// cost is one string test per hook fire.

type TurnMarks = {
  /** Date.now() at the start of the tools phase (turn anchor). */
  turnStartAt?: number;
  toolsMs?: number;
  contextMs?: number;
  /** Date.now() when the context phase returned. */
  contextEndAt?: number;
  /** Date.now() when llm_input fired for the in-flight call. */
  llmInputAt?: number;
};

const MAX_ENTRIES = 200;

export function turnTimingEnabled(): boolean {
  return /^(1|true|yes|on)$/i.test((process.env.PLAYER_ONE_TURN_TIMING ?? "").trim());
}

function getMap(): Map<string, TurnMarks> {
  const g = globalThis as Record<string, unknown>;
  let m = g.__playerOneTurnTiming as Map<string, TurnMarks> | undefined;
  if (!m) {
    m = new Map();
    g.__playerOneTurnTiming = m;
  }
  return m;
}

function keyFor(agentId: string, sessionKey: string | null | undefined): string {
  return `${agentId}::${sessionKey ?? ""}`;
}

function entryFor(key: string): TurnMarks {
  const m = getMap();
  let e = m.get(key);
  if (!e) {
    // Bound the map: abandoned turns (provider errors, aborts) would
    // otherwise accumulate for the life of the runtime process.
    if (m.size >= MAX_ENTRIES) {
      const oldest = m.keys().next().value;
      if (oldest !== undefined) {
        m.delete(oldest);
      }
    }
    e = {};
    m.set(key, e);
  }
  return e;
}

/** Short, readable session tag for log lines (tail of the session key). */
function sessionTag(sessionKey: string | null | undefined): string {
  const s = sessionKey ?? "";
  return s.length > 28 ? `…${s.slice(-28)}` : s;
}

/** Record one before_prompt_build phase. Call from a finally so failures count too. */
export function recordPromptBuildPhase(
  agentId: string,
  sessionKey: string | null | undefined,
  phase: "tools" | "context",
  ms: number,
): void {
  if (!turnTimingEnabled()) {
    return;
  }
  const e = entryFor(keyFor(agentId, sessionKey));
  if (phase === "tools") {
    e.turnStartAt = Date.now() - ms;
    e.toolsMs = ms;
  } else {
    // No tools phase seen (e.g. filter returned nothing): anchor here instead.
    e.turnStartAt ??= Date.now() - ms;
    e.contextMs = ms;
    e.contextEndAt = Date.now();
  }
}

/** llm_input fired: the request is about to hit the provider. */
export function recordLlmInput(agentId: string, sessionKey: string | null | undefined): void {
  if (!turnTimingEnabled()) {
    return;
  }
  const e = entryFor(keyFor(agentId, sessionKey));
  e.llmInputAt = Date.now();
  // First call of the turn has prompt-build marks; continuation calls in a
  // tool loop do not (and log only their provider time at llm_output).
  if (e.contextEndAt !== undefined) {
    const gap = e.llmInputAt - e.contextEndAt;
    console.log(
      `[turn-timing] agent=${agentId} session=${sessionTag(sessionKey)} ` +
        `tools-phase=${e.toolsMs ?? "-"}ms context-phase=${e.contextMs ?? "-"}ms ` +
        `hook-end->llm_input=${gap}ms`,
    );
  }
}

/** llm_output fired: provider response (full stream) has landed. */
export function recordLlmOutput(agentId: string, sessionKey: string | null | undefined): void {
  if (!turnTimingEnabled()) {
    return;
  }
  const m = getMap();
  const key = keyFor(agentId, sessionKey);
  const e = m.get(key);
  if (!e?.llmInputAt) {
    return;
  }
  const providerMs = Date.now() - e.llmInputAt;
  const total = e.turnStartAt !== undefined ? ` total=${Date.now() - e.turnStartAt}ms` : "";
  console.log(`[turn-timing] agent=${agentId} session=${sessionTag(sessionKey)} provider=${providerMs}ms${total}`);
  // Clear the turn anchor so a continuation call doesn't re-report a stale
  // total, but keep nothing else — the next llm_input recreates marks.
  m.delete(key);
}
