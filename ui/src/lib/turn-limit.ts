/**
 * The installation's one turn limit (`agents.defaults.maxConcurrentTurns`) and its mode
 * (`agents.defaults.turnLimitMode`): "global", the default, makes the limit bind every kind of turn; "lanes" is the
 * off switch, the older per-lane widths. Both hot-reload. The runtime owns
 * the modes (`runtime/src/config/turn-limit-mode.ts`); the copy here is pinned to it by
 * `platform-tests/unit/turn-limit-mode.parity.test.ts`. This reads and writes the two keys.
 */
export const TURN_LIMIT_MODES = ["global", "lanes"] as const;

export type TurnLimitMode = (typeof TURN_LIMIT_MODES)[number];

export const DEFAULT_TURN_LIMIT_MODE: TurnLimitMode = "global";

export interface TurnLimitSettings {
  /** Null when the config holds none (a runtime older than the one limit, or "lanes" left unset). */
  limit: number | null;
  mode: TurnLimitMode;
}

/** A whole number of turns the runtime accepts: one or more. */
export function isValidTurnLimit(value: number): boolean {
  return Number.isInteger(value) && value >= 1;
}

/** The limit and mode a config read names; a value the runtime would refuse reads as none, or as the default mode. */
export function readTurnLimit(config: unknown): TurnLimitSettings {
  const defaults = (
    config as { agents?: { defaults?: { maxConcurrentTurns?: unknown; turnLimitMode?: unknown } } } | undefined
  )?.agents?.defaults;
  const stored = defaults?.maxConcurrentTurns;
  return {
    limit: typeof stored === "number" && isValidTurnLimit(stored) ? stored : null,
    mode: TURN_LIMIT_MODES.find((mode) => mode === defaults?.turnLimitMode) ?? DEFAULT_TURN_LIMIT_MODE,
  };
}

/** The config patch that sets the limit. */
export function turnLimitPatch(limit: number): Record<string, unknown> {
  return { agents: { defaults: { maxConcurrentTurns: limit } } };
}

/** The config patch that sets the mode: the default clears the key, so the installation follows the default. */
export function turnLimitModePatch(mode: TurnLimitMode): Record<string, unknown> {
  return { agents: { defaults: { turnLimitMode: mode === DEFAULT_TURN_LIMIT_MODE ? null : mode } } };
}
