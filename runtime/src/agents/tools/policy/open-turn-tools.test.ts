/**
 * What a turn on a PUBLIC LINK may use, decided by the ONE decider.
 *
 * The caller is anybody on the internet, so the jail's floor is clamped again:
 * read and search, the owner's own `sandbox_` tools, and nothing that schedules
 * a paid turn, pushes to the operator, writes anything or speaks on a phone.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setCatalogue } from "../dynamic/catalogue.js";
import { SANDBOX_BUILTINS } from "./agent-groups-access.js";
import {
  CONNECTION_CHAT_ONLY_TOOLS,
  OPEN_TURN_NOT_SANDBOXED_ALLOW,
  OPEN_TURN_TOOLS,
  OPEN_TURN_WITHHELD_TOOLS,
  OPERATOR_ONLY_FLOOR_TOOLS,
  resolveTurnAllowList,
  resolveTurnToolDispatch,
  resolveTurnToolPlan,
  type ToolVisibilityTurnInputs,
} from "./turn-allow-list.js";

/** A jailed agent with the whole floor, one tool of its owner's, and one alias. */
const FLOOR_AND_DYNAMICS = [...SANDBOX_BUILTINS, "sandbox_order_status"];

// The owner's tool is inside the jail's ceiling because the catalogue grants it.
beforeAll(() => {
  setCatalogue([{ name: "sandbox_order_status", availableToAgents: ["shopbot"] }] as never);
});
afterAll(() => {
  setCatalogue([]);
});

const turn = (over: Partial<ToolVisibilityTurnInputs>): ToolVisibilityTurnInputs => ({
  agentId: "shopbot",
  isSandbox: true,
  effective: { forceLoaded: [...FLOOR_AND_DYNAMICS], hinted: [] },
  allowlist: null,
  toolPolicy: null,
  loadedTools: [],
  registryToolNames: [],
  modeForcedTools: [],
  sandboxFloor: { persistedAllow: [...SANDBOX_BUILTINS], deny: [] },
  ...over,
});

describe("the four lists are the whole floor, so a floor addition is a decision", () => {
  it("names every built-in on the jail floor exactly once, in one list or another", () => {
    // A tool added to `SANDBOX_BUILTINS` reddens this until somebody chooses.
    // At RUNTIME it is already absent from a public link, which is the point
    // of an allow-list: this pin is what makes the absence deliberate.
    const classified = [
      ...OPEN_TURN_TOOLS,
      ...OPEN_TURN_WITHHELD_TOOLS,
      ...CONNECTION_CHAT_ONLY_TOOLS,
      ...OPERATOR_ONLY_FLOOR_TOOLS,
    ];
    expect(classified.toSorted()).toEqual([...SANDBOX_BUILTINS].toSorted());
    expect(new Set(classified).size).toBe(SANDBOX_BUILTINS.length);
  });
});

describe("remote_send, the jailed agent's send to the other side of a connection chat", () => {
  it("is on the jailed kernel in a connection chat, and off it in every other chat", () => {
    expect(CONNECTION_CHAT_ONLY_TOOLS).toEqual(["remote_send"]);
    expect(resolveTurnAllowList(turn({ connectionChat: true }))).toContain("remote_send");
    // THE CONTROL: the same agent, the same floor, its own chat.
    const own = resolveTurnAllowList(turn({}));
    expect(own).not.toContain("remote_send");
    expect(own).toContain("call_say");
  });

  it("is never on a public link, whatever else the turn is told", () => {
    for (const restoreWithheldTools of [false, true]) {
      const open = resolveTurnAllowList(turn({ connectionChat: true, openTurn: { restoreWithheldTools } }));
      expect(open, `restore=${restoreWithheldTools}`).not.toContain("remote_send");
    }
  });

  it("is dispatchable exactly where it is declared", () => {
    const connection = resolveTurnToolDispatch(turn({ connectionChat: true }));
    expect(connection.dispatchable).toContain("remote_send");
    expect(resolveTurnToolDispatch(turn({ loadedTools: ["remote_send"] })).dispatchable).not.toContain("remote_send");
  });

  it("still loses to the jail's own deny", () => {
    const denied = resolveTurnAllowList(
      turn({ connectionChat: true, sandboxFloor: { persistedAllow: [...SANDBOX_BUILTINS], deny: ["remote_send"] } }),
    );
    expect(denied).not.toContain("remote_send");
  });
});

describe("team_chat_display, the operator's own display setting", () => {
  it("is on a sandboxed agent's own chat, where the operator can ask it", () => {
    expect(OPERATOR_ONLY_FLOOR_TOOLS).toEqual(["team_chat_display"]);
    expect(resolveTurnAllowList(turn({}))).toContain("team_chat_display");
  });

  it("is never on a public link, whatever the publication restores: a visitor is never the operator", () => {
    for (const restoreWithheldTools of [false, true]) {
      const open = resolveTurnAllowList(turn({ openTurn: { restoreWithheldTools } }));
      expect(open, `restore=${restoreWithheldTools}`).not.toContain("team_chat_display");
    }
  });
});

describe("a turn on a public link", () => {
  it("gets the read and search floor and the owner's sandbox_ tools, and none of the seven", () => {
    // THE CONTROL: the same agent on any other chat has every one of them.
    const ordinary = resolveTurnAllowList(turn({}));
    for (const name of OPEN_TURN_WITHHELD_TOOLS) {
      expect(ordinary, `${name} on an ordinary jailed turn`).toContain(name);
    }

    const open = resolveTurnAllowList(turn({ openTurn: { restoreWithheldTools: false } }));
    expect(open.toSorted()).toEqual([...OPEN_TURN_TOOLS, "sandbox_order_status"].toSorted());
    for (const name of OPEN_TURN_WITHHELD_TOOLS) {
      expect(open, `${name} on a public link`).not.toContain(name);
    }
  });

  it("drops a floor tool nobody has classified, which is what an allow-list is for", () => {
    const open = resolveTurnAllowList(
      turn({
        effective: { forceLoaded: [...FLOOR_AND_DYNAMICS, "a_tool_added_next_year"], hinted: [] },
        sandboxFloor: { persistedAllow: [...SANDBOX_BUILTINS, "a_tool_added_next_year"], deny: [] },
        openTurn: { restoreWithheldTools: false },
      }),
    );
    expect(open).not.toContain("a_tool_added_next_year");
  });

  it("does not get the speak-back tool a voice mode would force on", () => {
    const open = resolveTurnAllowList(
      turn({ modeForcedTools: ["call_say"], openTurn: { restoreWithheldTools: false } }),
    );
    expect(open).not.toContain("call_say");
  });

  it("gets the seven back, together, when the publication's switch restores them", () => {
    const restored = resolveTurnAllowList(turn({ openTurn: { restoreWithheldTools: true } }));
    expect(restored.toSorted()).toEqual(
      FLOOR_AND_DYNAMICS.filter(
        (name) => !CONNECTION_CHAT_ONLY_TOOLS.includes(name) && !OPERATOR_ONLY_FLOOR_TOOLS.includes(name),
      ).toSorted(),
    );
  });

  it("narrows the jail and never widens it: a tool the jail denies stays denied with the switch on", () => {
    const restored = resolveTurnAllowList(
      turn({
        sandboxFloor: { persistedAllow: [...SANDBOX_BUILTINS], deny: ["ui_show", "read"] },
        openTurn: { restoreWithheldTools: true },
      }),
    );
    expect(restored).not.toContain("ui_show");
    expect(restored).not.toContain("read");
  });

  it("dispatches exactly what it declares, and declares no deferred universe", () => {
    const inputs = turn({ loadedTools: ["exec"], openTurn: { restoreWithheldTools: false } });
    const { kernel, dispatchable } = resolveTurnToolDispatch(inputs, { supportsDeferredToolUniverse: true });
    expect(dispatchable).toEqual(kernel);
    expect(resolveTurnToolPlan(inputs, { supportsDeferredToolUniverse: true }).enabled).toBe(false);
  });
});

describe("THE EMPTY-LIST TRAP: an empty allow list means 'no filter' at the attempt site", () => {
  it("answers an agent that has LEFT THE JAIL with a list naming no real tool, never an empty one", () => {
    // `attempt.ts`: `if (decidedAllow.length === 0) return toolsPhaseResult?.tools`,
    // that is, NO FILTER. So `[]` here would hand a stranger's turn every tool
    // an unjailed agent has.
    const unjailed = turn({
      isSandbox: false,
      sandboxFloor: undefined,
      effective: { forceLoaded: ["exec", "edit", "read", "oc_vault"], hinted: [] },
      loadedTools: ["browser"],
      openTurn: { restoreWithheldTools: true },
    });
    // THE CONTROL: without `openTurn` this is an ordinary local agent's list.
    expect(resolveTurnAllowList({ ...unjailed, openTurn: undefined })).toContain("exec");

    const decided = resolveTurnToolDispatch(unjailed, { supportsDeferredToolUniverse: true, senderIsOwner: true });
    expect(decided.kernel).toEqual([...OPEN_TURN_NOT_SANDBOXED_ALLOW]);
    expect(decided.kernel.length).toBeGreaterThan(0);
    // Nothing the session loaded comes back through the dispatch surface.
    expect(decided.dispatchable).toEqual(decided.kernel);
    expect(resolveTurnToolPlan(unjailed, { supportsDeferredToolUniverse: true }).enabled).toBe(false);
  });

  it("is a name no tool can have", () => {
    for (const name of OPEN_TURN_NOT_SANDBOXED_ALLOW) {
      // Tool names are identifiers; `@` and `:` are in none of them.
      expect(name).toMatch(/[@:]/);
      expect([...SANDBOX_BUILTINS] as string[]).not.toContain(name);
    }
  });

  it("answers the same way when the jail's own list leaves an open turn nothing", () => {
    const decided = resolveTurnAllowList(
      turn({
        effective: { forceLoaded: ["ui_show"], hinted: [] },
        sandboxFloor: { persistedAllow: ["ui_show"], deny: [] },
        openTurn: { restoreWithheldTools: false },
      }),
    );
    expect(decided).toEqual([...OPEN_TURN_NOT_SANDBOXED_ALLOW]);
  });
});
