import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runBeforeToolCallHook } from "./pi-tools.before-tool-call.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "./turn-origin.js";

const infoLines = vi.hoisted(() => [] as string[]);

vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) => {
      const real = actual.createSubsystemLogger(subsystem);
      if (subsystem !== "agents/tools") {
        return real;
      }
      return { ...real, info: (line: string) => infoLines.push(line) };
    },
  };
});

const SESSION_KEY = "agent:main:subagent:worker-3f2a";
const SECRET_LOOKING_ARG = "cat notes-for-the-release.txt";

const refusedLines = () => infoLines.filter((line) => line.startsWith("evt=outside-turn-refused "));

beforeEach(() => {
  infoLines.length = 0;
  resetRunTurnOriginsForTest();
});

afterEach(() => {
  resetRunTurnOriginsForTest();
});

describe("an outside-turn refusal at tool dispatch", () => {
  it("writes one log line with ids and the turn's origin facts, and none of the call's arguments", async () => {
    holdRunTurnOrigin("run-outside", { origin: undefined, passedOn: true }, SESSION_KEY);

    const outcome = await runBeforeToolCallHook({
      toolName: "exec",
      params: { command: SECRET_LOOKING_ARG },
      ctx: { runId: "run-outside", sessionKey: SESSION_KEY, agentId: "main" },
    });

    expect(outcome).toMatchObject({ blocked: true, code: "outside_turn" });
    const lines = refusedLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(
      `evt=outside-turn-refused tool=exec runId=run-outside sessionKey=${SESSION_KEY} agentId=main ` +
        "source=run origin=none passedOn=true",
    );
    expect(lines[0]).not.toContain(SECRET_LOOKING_ARG);
  });

  it("names a run that holds no turn at all", async () => {
    await runBeforeToolCallHook({
      toolName: "journal",
      params: {},
      ctx: { runId: "run-unknown", sessionKey: SESSION_KEY, agentId: "main" },
    });

    expect(refusedLines()).toEqual([
      `evt=outside-turn-refused tool=journal runId=run-unknown sessionKey=${SESSION_KEY} agentId=main ` +
        "source=run heldTurn=false",
    ]);
  });

  it("names a dispatch with no run, turn or context, and never prints a blank id", async () => {
    await runBeforeToolCallHook({
      toolName: "exec",
      params: {},
      ctx: { enforceOutsideTurnGate: true, sessionKey: " ", agentId: "" },
    });

    expect(refusedLines()).toEqual([
      "evt=outside-turn-refused tool=exec runId=none sessionKey=none agentId=none source=none heldTurn=false",
    ]);
  });

  it("writes nothing for an inside turn or an allowlisted tool", async () => {
    holdRunTurnOrigin("run-inside", { origin: "operator", passedOn: false }, SESSION_KEY);
    holdRunTurnOrigin("run-outside", { origin: "remote", passedOn: false }, SESSION_KEY);

    const inside = await runBeforeToolCallHook({
      toolName: "exec",
      params: {},
      ctx: { runId: "run-inside", sessionKey: SESSION_KEY, agentId: "main" },
    });
    const allowlisted = await runBeforeToolCallHook({
      toolName: "teammate_send",
      params: {},
      ctx: { runId: "run-outside", sessionKey: SESSION_KEY, agentId: "main" },
    });

    expect(inside).toMatchObject({ blocked: false });
    expect(allowlisted).toMatchObject({ blocked: false });
    expect(refusedLines()).toEqual([]);
  });
});
