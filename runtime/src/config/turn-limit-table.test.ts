import { describe, expect, it } from "vitest";
import {
  OPEN_LANE_WIDTH,
  resolveTurnLimit,
  resolveTurnLimitMode,
  seedTurnLimit,
  turnLimitNeedsSeed,
} from "./agent-limits.js";
import { TURN_LIMIT_FLOOR, turnLimitFromMachine } from "./turn-limit-table.js";

const GB = 1024 ** 3;

describe("the one turn limit's first guess: memory and cores in, turns out", () => {
  it.each([
    // [what it is, memory, cores, turns]
    ["a 512 MiB, 1 core tenant", 0.5 * GB, 1, 4],
    ["a 2 GiB, 1 core tenant", 2 * GB, 1, 8],
    ["a 3 GiB, 2 core dev box", 3 * GB, 2, 12],
    ["an 8 GiB MemoryMax (as on mai) on 8 cores", 8 * GB, 8, 32],
    ["an 8 GiB box held to 2 cores", 8 * GB, 2, 16],
    ["a 64 GiB, 32 core box", 64 * GB, 32, 64],
    ["a 1.5 GiB box with 2.5 cores of quota", 1.5 * GB, 2.5, 6],
  ])("%s (%i bytes, %i cores) gets %i turns", (_name, memoryBytes, cores, turns) => {
    expect(turnLimitFromMachine({ memoryBytes, cores })).toBe(turns);
  });

  it("lets the known input decide when the other is unknown, and gives the floor when both are", () => {
    expect(turnLimitFromMachine({ memoryBytes: null, cores: 4 })).toBe(32);
    expect(turnLimitFromMachine({ memoryBytes: 2 * GB, cores: null })).toBe(8);
    expect(turnLimitFromMachine({ memoryBytes: null, cores: null })).toBe(TURN_LIMIT_FLOOR);
  });

  it("seeds from the machine alone, never from an existing install's old lane widths", () => {
    const machine = { memoryBytes: 8 * GB, cores: 8 };
    expect(seedTurnLimit({}, machine)).toBe(32);
    // mai on 24 Nov 2026: main and subagent at 1000 for Frank's live test.
    expect(
      seedTurnLimit({ agents: { defaults: { maxConcurrent: 1000, subagents: { maxConcurrent: 1000 } } } }, machine),
    ).toBe(32);
    expect(seedTurnLimit({ agents: { defaults: { maxConcurrent: 4 } } }, machine)).toBe(32);
  });
});

describe("the one turn limit's modes", () => {
  const machine = { memoryBytes: 4 * GB, cores: 4, cpuLimit: null };

  it("is on by default: the limit binds, main and subagent are opened up, operator first", () => {
    expect(resolveTurnLimitMode({})).toBe("global");
    const turns = resolveTurnLimit({ agents: { defaults: { maxConcurrentTurns: 12, maxConcurrent: 4 } } }, machine);
    expect(turns).toMatchObject({
      mode: "global",
      limit: 12,
      mainWidth: OPEN_LANE_WIDTH,
      subagentWidth: OPEN_LANE_WIDTH,
      operatorFirst: true,
      source: "configured",
    });
  });

  it("applies the seed in memory on a first start, before its write lands", () => {
    expect(resolveTurnLimit({}, machine)).toMatchObject({ limit: 16, source: "seed" });
    expect(turnLimitNeedsSeed({})).toBe(true);
    expect(turnLimitNeedsSeed({ agents: { defaults: { maxConcurrentTurns: 9 } } })).toBe(false);
  });

  it('puts the older lanes back exactly under "lanes": widths bind, no operator-first, nothing seeded', () => {
    const cfg = {
      agents: { defaults: { turnLimitMode: "lanes" as const, maxConcurrent: 4, subagents: { maxConcurrent: 8 } } },
    };
    expect(turnLimitNeedsSeed(cfg)).toBe(false);
    expect(resolveTurnLimit(cfg, machine)).toEqual({
      mode: "lanes",
      limit: null,
      mainWidth: 4,
      subagentWidth: 8,
      operatorFirst: false,
      source: "none",
    });
    // An explicit budget under "lanes" is the older optional budget, as before.
    expect(
      resolveTurnLimit({ agents: { defaults: { ...cfg.agents.defaults, maxConcurrentTurns: 20 } } }, machine),
    ).toMatchObject({ limit: 20, source: "configured" });
  });
});
