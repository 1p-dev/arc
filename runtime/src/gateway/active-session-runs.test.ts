import { describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { countActiveAgents, listActiveSessionRuns } from "./active-session-runs.js";
import type { ChatAbortControllerEntry } from "./chat-abort.js";

function entry(
  sessionKey: string,
  sessionId: string,
  startedAtMs: number,
  origin?: "chat" | "agent",
): ChatAbortControllerEntry {
  return {
    controller: new AbortController(),
    sessionId,
    sessionKey,
    startedAtMs,
    expiresAtMs: startedAtMs + 60_000,
    origin,
  };
}

describe("listActiveSessionRuns", () => {
  it("projects current in-memory runs without collapsing conversations", () => {
    const controllers = new Map<string, ChatAbortControllerEntry>([
      ["run-one", entry("agent:writer:aa:one", "session-one", 100)],
      ["run-two", entry("agent:writer:aa:one", "session-one", 200, "agent")],
    ]);

    expect(listActiveSessionRuns(controllers, () => "project-one")).toEqual([
      {
        sessionKey: "agent:writer:aa:one",
        sessionId: "session-one",
        runId: "run-two",
        agentId: "writer",
        projectId: "project-one",
        startedAt: 200,
        origin: "agent",
      },
      {
        sessionKey: "agent:writer:aa:one",
        sessionId: "session-one",
        runId: "run-one",
        agentId: "writer",
        projectId: "project-one",
        startedAt: 100,
        origin: "chat",
      },
    ]);
    expect(countActiveAgents(controllers)).toBe(1);
  });

  it("falls back to the default project when project lookup is unavailable", () => {
    const controllers = new Map<string, ChatAbortControllerEntry>([
      ["run-one", entry("main", "session-one", 100)],
    ]);

    expect(
      listActiveSessionRuns(controllers, () => {
        throw new Error("db unavailable");
      })[0],
    ).toMatchObject({ agentId: "main", projectId: DEFAULT_PROJECT_ID, origin: "chat" });
  });
});
