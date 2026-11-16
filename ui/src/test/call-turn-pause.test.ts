// The installation's pause before a caller's turn ends: the choices and the default are the runtime's
// (runtime/src/voice/turn-end.ts), and the UI's list is a copy, so it is pinned here to them. A choice the UI offers
// that the runtime lacks would be refused by the config's schema; one the runtime has that the UI lacks could never be
// chosen.

import { describe, expect, it } from "vitest";
import {
  CALL_TURN_PAUSES,
  callTurnPausePatch,
  DEFAULT_CALL_TURN_PAUSE,
  readCallTurnPause,
} from "@/lib/call-turn-pause";

type TurnEndModule = { CALL_TURN_PAUSES: Record<string, number>; DEFAULT_CALL_TURN_PAUSE: string };

// Loaded through import.meta.glob, as call-language.test.ts loads the gateway's language rule: Vite may read a file
// outside ui/ that way, and the UI's type-check does not follow it.
const RUNTIME = Object.values(
  import.meta.glob<TurnEndModule>("../../../runtime/src/voice/turn-end.ts", { eager: true }),
);

describe("the pause before a caller's turn ends", () => {
  it("offers the runtime's choices, shortest first, with the runtime's default", () => {
    expect(RUNTIME, "runtime/src/voice/turn-end.ts has moved: re-point this glob").toHaveLength(1);
    const runtime = RUNTIME[0]!;
    expect([...CALL_TURN_PAUSES]).toEqual(Object.keys(runtime.CALL_TURN_PAUSES));
    const lengths = CALL_TURN_PAUSES.map((pause) => runtime.CALL_TURN_PAUSES[pause]!);
    expect(lengths).toEqual([...lengths].sort((a, b) => a - b));
    expect(DEFAULT_CALL_TURN_PAUSE).toBe(runtime.DEFAULT_CALL_TURN_PAUSE);
  });

  it("reads a stored choice, and the default for none or for a value that is no choice", () => {
    expect(readCallTurnPause({ agents: { defaults: { callTurnPause: "long" } } })).toBe("long");
    for (const config of [undefined, {}, { agents: {} }, { agents: { defaults: { callTurnPause: "medium" } } }]) {
      expect(readCallTurnPause(config)).toBe(DEFAULT_CALL_TURN_PAUSE);
    }
  });

  it("writes a choice, and clears the setting for the default so the installation follows it", () => {
    expect(callTurnPausePatch("short")).toEqual({ agents: { defaults: { callTurnPause: "short" } } });
    expect(callTurnPausePatch(DEFAULT_CALL_TURN_PAUSE)).toEqual({ agents: { defaults: { callTurnPause: null } } });
  });
});
