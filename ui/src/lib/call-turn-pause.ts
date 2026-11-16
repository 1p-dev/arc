/**
 * The installation's pause before a caller's turn ends on a call (`agents.defaults.callTurnPause`): how long the person
 * may fall silent before the call takes their words as finished. The choices and the default are the runtime's
 * (`runtime/src/voice/turn-end.ts` CALL_TURN_PAUSES); `call-turn-pause.test.ts` pins this copy to them.
 */
export const CALL_TURN_PAUSES = ["short", "normal", "long"] as const;

export type CallTurnPause = (typeof CALL_TURN_PAUSES)[number];

export const DEFAULT_CALL_TURN_PAUSE: CallTurnPause = "normal";

export const CALL_TURN_PAUSE_LABEL: Record<CallTurnPause, string> = {
  short: "Short",
  normal: "Normal",
  long: "Long",
};

/** The pause a config read names, or the default for none or a value that is no choice. */
export function readCallTurnPause(config: unknown): CallTurnPause {
  const agents = (config as { agents?: { defaults?: { callTurnPause?: unknown } } } | undefined)?.agents;
  const stored = agents?.defaults?.callTurnPause;
  return CALL_TURN_PAUSES.find((pause) => pause === stored) ?? DEFAULT_CALL_TURN_PAUSE;
}

/** The config patch that sets a pause: the default clears it, so the installation follows the default. */
export function callTurnPausePatch(pause: CallTurnPause): Record<string, unknown> {
  return { agents: { defaults: { callTurnPause: pause === DEFAULT_CALL_TURN_PAUSE ? null : pause } } };
}
