import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionLastTurn } from "./pi-embedded-runner/run/session-last-turn.js";
import type { SessionTurnPlace } from "./pi-embedded-runner/run/session-turn-place.js";

// The run that only compacts starts in the session's own place: its live
// row's transcript and the configuration's workspace and agent directory,
// whatever record the last turn came from. A turn naming another place starts
// no run, and the service's fallback decides what happens next.

const runEmbeddedPiAgent = vi.hoisted(() => vi.fn());
const readSessionTurnPlace = vi.hoisted(() => vi.fn<() => SessionTurnPlace | undefined>());

vi.mock("./pi-embedded.js", () => ({
  runEmbeddedPiAgent,
  isEmbeddedPiRunActive: () => false,
}));

vi.mock("./pi-embedded-runner/run/session-turn-place.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./pi-embedded-runner/run/session-turn-place.js")>();
  return { ...actual, readSessionTurnPlace };
});

vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  return { ...actual, loadConfig: () => ({}) };
});

const { runCompactOnlyTurn } = await import("./compaction-request.js");

const SESSION_KEY = "agent:main:chat:one";
const PLACE: SessionTurnPlace = {
  sessionKeys: [SESSION_KEY],
  sessionId: "s-1",
  agentId: "main",
  sessionFile: "/state/agents/main/sessions/s-1.jsonl",
  workspaceDir: "/workspaces/main",
  workspaceDirs: ["/workspaces/main"],
  agentDir: "/state/agents/main/agent",
};

function turn(over: Partial<SessionLastTurn> = {}): SessionLastTurn {
  return {
    sessionId: "s-1",
    sessionKey: SESSION_KEY,
    agentId: "main",
    sessionFile: PLACE.sessionFile,
    workspaceDir: PLACE.workspaceDir,
    agentDir: PLACE.agentDir,
    provider: "anthropic",
    model: "claude-x",
    ...over,
  };
}

const request = { sessionKey: SESSION_KEY, sessionId: "s-1", source: "user" as const };

describe("the run that only compacts", () => {
  beforeEach(() => {
    runEmbeddedPiAgent.mockReset().mockResolvedValue({ compactOnly: { compacted: true, tokensAfter: 10 } });
    readSessionTurnPlace.mockReset().mockReturnValue(PLACE);
  });

  it("starts in the session's own place", async () => {
    const outcome = await runCompactOnlyTurn({ turn: turn(), request, episodeId: "cmp-1" });

    expect(outcome).toEqual({ compacted: true, tokensAfter: 10 });
    expect(runEmbeddedPiAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: SESSION_KEY,
        sessionId: "s-1",
        sessionFile: PLACE.sessionFile,
        workspaceDir: PLACE.workspaceDir,
        agentDir: PLACE.agentDir,
        compactOnly: expect.objectContaining({ operationId: "cmp-1" }),
      }),
    );
  });

  it("starts no run for a turn whose transcript file is not the session's own", async () => {
    const outcome = await runCompactOnlyTurn({
      turn: turn({ sessionFile: "/state/agents/other/sessions/s-9.jsonl" }),
      request,
      episodeId: "cmp-1",
    });

    expect(outcome).toEqual({ compacted: false, reason: "last_turn_refused", detail: "other_session_file" });
    expect(runEmbeddedPiAgent).not.toHaveBeenCalled();
  });

  it("starts no run for a turn whose agent directory is not its agent's", async () => {
    const outcome = await runCompactOnlyTurn({
      turn: turn({ agentDir: "/somewhere/else" }),
      request,
      episodeId: "cmp-1",
    });

    expect(outcome).toEqual({ compacted: false, reason: "last_turn_refused", detail: "other_agent_dir" });
    expect(runEmbeddedPiAgent).not.toHaveBeenCalled();
  });

  it("starts no run for a session with no row", async () => {
    readSessionTurnPlace.mockReturnValue(undefined);

    const outcome = await runCompactOnlyTurn({ turn: turn(), request, episodeId: "cmp-1" });

    expect(outcome).toEqual({ compacted: false, reason: "last_turn_refused", detail: "no_row" });
    expect(runEmbeddedPiAgent).not.toHaveBeenCalled();
  });

  it("names the chat on its run while it runs, so its frames reach the chat, and forgets it after, even on a throw", async () => {
    const { getAgentRunContext } = await import("../infra/agent-events.js");
    const seen: Array<string | undefined> = [];
    runEmbeddedPiAgent.mockImplementationOnce(async (params: { runId: string }) => {
      seen.push(getAgentRunContext(params.runId)?.sessionKey);
      return { compactOnly: { compacted: true } };
    });

    await runCompactOnlyTurn({ turn: turn(), request, episodeId: "cmp-1" });
    expect(seen).toEqual([SESSION_KEY]);
    expect(getAgentRunContext("compact-cmp-1")).toBeUndefined();

    runEmbeddedPiAgent.mockRejectedValueOnce(new Error("lane withdrawn"));
    await expect(runCompactOnlyTurn({ turn: turn(), request, episodeId: "cmp-2" })).rejects.toThrow();
    expect(getAgentRunContext("compact-cmp-2")).toBeUndefined();
  });
});
