import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildArcTree } from "../arc-live/tree.js";
import type { SessionTeamRow } from "../chat-catalog/session-team.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions/types.js";
import {
  acquireTurnSlot,
  configureTurnBudget,
  resetTurnBudgetForTests,
  setTurnBackgroundHold,
} from "../process/turn-budget.js";
import { buildSessionGroupMember } from "./session-utils.js";

describe("disk-hold row state in session group and arc tree (T-1202)", () => {
  beforeEach(() => {
    resetTurnBudgetForTests();
    configureTurnBudget({ budget: 4, reservedInteractive: 1 });
  });

  afterEach(() => {
    resetTurnBudgetForTests();
  });

  it("overrides stale done status with paused and pauseReason=disk when a turn is held for disk", async () => {
    const key = "agent:daedalus:subagent:a2a-roller";
    const store: Record<string, SessionEntry> = {
      [key]: {
        sessionId: "sess-roller",
        updatedAt: 1_796_216_570_000,
        displayName: "Roll 42 roller",
        status: "done",
        reportsTo: "agent:ops-manager:subagent:a2a-lead",
      },
    };
    const cfg = {} as PlayerOneConfig;

    setTurnBackgroundHold("disk-critical", "disk critical: free space is nearly exhausted");
    const pending = acquireTurnSlot({ class: "background", sessionKey: key, lane: "subagent", runId: "run-held" });

    const member = buildSessionGroupMember({
      key,
      depth: 1,
      parentKey: "agent:ops-manager:subagent:a2a-lead",
      childKeys: [],
      store,
      cfg,
    });
    expect(member.status).toBe("paused");
    expect(member.pauseReason).toBe("disk");

    const row: SessionTeamRow = {
      ...member,
      rootKey: "agent:main:main",
      lastActiveAt: null,
      messageCount: 1,
      firstText: null,
    };
    const tree = buildArcTree({
      tree: { rootKey: "agent:main:main", rows: [row], truncated: false },
      latest: new Map(),
    });
    expect(tree.sessions[0]).toMatchObject({
      key,
      state: "paused",
      pauseReason: "disk",
    });

    setTurnBackgroundHold("disk-critical", null);
    (await pending)();

    const afterClear = buildSessionGroupMember({
      key,
      depth: 1,
      parentKey: "agent:ops-manager:subagent:a2a-lead",
      childKeys: [],
      store,
      cfg,
    });
    expect(afterClear.status).toBe("done");
    expect(afterClear.pauseReason).toBeUndefined();
  });
});
