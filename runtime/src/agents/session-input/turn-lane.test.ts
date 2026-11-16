import { describe, expect, it } from "vitest";
import { isTeamWorkerSession, resolveSessionInputTurnLane } from "./turn-lane.js";

/**
 * Protocol test 3 (mai, 2026-11-16): `main` is four wide there, four writer
 * runs held every slot, and a message to their manager waited 82 s behind
 * them. A team worker's queued turns run on the subagent lane; the operator's
 * top chat, every chat that leads and the operator's own typed message keep
 * `main`.
 */
describe("the lane a queued session-input turn runs on", () => {
  const manager = "agent:main:subagent:a2a-manager";
  type Entry = Parameters<typeof isTeamWorkerSession>[1];

  it.each([
    ["a manager's worker", "agent:main:subagent:a2a-writer", { spawnedBy: manager, role: "worker" }, "subagent"],
    ["a worker started with no role", "agent:main:subagent:a2a-assembler", { spawnedBy: manager }, "subagent"],
    ["a top chat's own helper", "agent:main:subagent:a2a-helper", { spawnedBy: "agent:main:main" }, "subagent"],
    ["a dashboard child chat", "agent:main:dashboard:child", { parentSessionKey: "agent:main:main" }, "subagent"],
    ["a worker moved under a manager", "agent:main:dashboard:moved", { reportsTo: manager }, "subagent"],
    ["the operator's top chat", "agent:main:main", {}, undefined],
    ["a manager", manager, { spawnedBy: "agent:main:main", role: "manager" }, undefined],
    ["a manager below a manager", "agent:main:subagent:a2a-sub", { spawnedBy: manager, role: " Manager " }, undefined],
    [
      "a job's coordinator, which leads with no role",
      "agent:coordinator:subagent:job-j1-r1",
      { spawnedBy: "agent:main:main", childSessionKeys: ["agent:general:subagent:w1"] },
      undefined,
    ],
    ["a coding harness", "agent:codex:acp:1", { spawnedBy: manager, acp: { backend: "acpx" } }, undefined],
    ["a scheduled run a chat started", "agent:main:cron:nightly", { spawnedBy: "agent:main:main" }, undefined],
  ] as const)("%s: %s", (_name, sessionKey, entry, lane) => {
    expect(
      resolveSessionInputTurnLane({
        sessionKey,
        entry: entry as unknown as Entry,
        engramAdmitted: false,
        operatorTyped: false,
      }),
    ).toBe(lane);
  });

  it("keeps the operator's own message typed into a worker's chat on main: they are waiting on it", () => {
    expect(
      resolveSessionInputTurnLane({
        sessionKey: "agent:main:subagent:a2a-writer",
        entry: { spawnedBy: manager, role: "worker" },
        engramAdmitted: false,
        operatorTyped: true,
      }),
    ).toBeUndefined();
  });

  it("keeps an Engram-admitted run on the Engram lane, whoever it is below", () => {
    expect(
      resolveSessionInputTurnLane({
        sessionKey: "agent:engram:subagent:a2a-x",
        entry: { spawnedBy: manager, role: "worker" },
        engramAdmitted: true,
        operatorTyped: false,
      }),
    ).toBe("engram");
  });

  it("keeps a session with no row on main", () => {
    expect(isTeamWorkerSession("agent:main:subagent:a2a-gone", undefined)).toBe(false);
  });
});
