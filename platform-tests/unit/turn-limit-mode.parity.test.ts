import { describe, expect, it } from "vitest";
import { DEFAULT_TURN_LIMIT_MODE, TURN_LIMIT_MODES } from "../../runtime/src/config/turn-limit-mode.js";
import {
  DEFAULT_TURN_LIMIT_MODE as UI_DEFAULT_TURN_LIMIT_MODE,
  readTurnLimit,
  TURN_LIMIT_MODES as UI_TURN_LIMIT_MODES,
  turnLimitModePatch,
} from "../../ui/src/lib/turn-limit.js";

/**
 * The one turn limit's modes are the runtime's (`config/turn-limit-mode.ts`), and the Admin page keeps a copy it cannot
 * import (`ui/src/lib/turn-limit.ts`), which reads the mode from config and writes the off switch. This fails when the
 * copy drifts from the modes the runtime's schema accepts.
 */

describe("the Admin page's copy of the turn limit modes", () => {
  it("names the runtime's modes, in its order, with its default", () => {
    expect([...UI_TURN_LIMIT_MODES]).toEqual([...TURN_LIMIT_MODES]);
    expect(UI_DEFAULT_TURN_LIMIT_MODE).toBe(DEFAULT_TURN_LIMIT_MODE);
  });

  it.each(TURN_LIMIT_MODES)("reads back %s as the mode it writes", (mode) => {
    const patch = turnLimitModePatch(mode) as { agents: { defaults: { turnLimitMode: string | null } } };
    const written = patch.agents.defaults.turnLimitMode;
    expect(readTurnLimit({ agents: { defaults: { turnLimitMode: written ?? undefined } } }).mode).toBe(mode);
  });
});
