/**
 * The modes of the one turn limit (`agents.defaults.turnLimitMode`), owned
 * here and imported by the config type, the schema and the limits
 * (config/agent-limits.ts). "global", the default: `maxConcurrentTurns` is
 * the one limit on turns running at once. "lanes": the off switch, the older
 * per-lane widths. The Admin page keeps a copy across the wire
 * (ui/src/lib/turn-limit.ts), pinned by
 * platform-tests/unit/turn-limit-mode.parity.test.ts.
 */
export const TURN_LIMIT_MODES = ["global", "lanes"] as const;

export type TurnLimitMode = (typeof TURN_LIMIT_MODES)[number];

export const DEFAULT_TURN_LIMIT_MODE: TurnLimitMode = "global";
