import path from "node:path";
import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../../config/config.js";
import { resolveAgentDir } from "../../agent-scope.js";
import type { SessionLastTurn } from "./session-last-turn.js";
import { bindLastTurnToPlace, sessionTurnPlace, type SessionTurnPlace } from "./session-turn-place.js";

// A run that only compacts repeats a session's last turn, and the turn's
// transcript, workspace and agent directory decide what it reads and where it
// writes the summary. They are the session's own, from its live row and the
// configuration; a turn that names others is refused.

const SESSIONS_DIR = "/state/agents/main/sessions";
const PLACE: SessionTurnPlace = {
  sessionKeys: ["agent:main:chat:one", "agent:main:chat:ONE"],
  sessionId: "s-1",
  agentId: "main",
  sessionFile: path.join(SESSIONS_DIR, "s-1.jsonl"),
  workspaceDir: "/workspaces/helper",
  workspaceDirs: ["/workspaces/helper", "/workspaces/main"],
  agentDir: "/state/agents/main/agent",
};

function turn(over: Partial<SessionLastTurn> = {}): SessionLastTurn {
  return {
    sessionId: "s-1",
    sessionKey: "agent:main:chat:one",
    agentId: "main",
    sessionFile: path.join(SESSIONS_DIR, "s-1.jsonl"),
    workspaceDir: "/workspaces/main",
    agentDir: "/state/agents/main/agent",
    provider: "anthropic",
    model: "claude-x",
    ...over,
  };
}

describe("a last turn bound to its session's place", () => {
  it("runs in its own place, with the place's values", () => {
    const bound = bindLastTurnToPlace(turn({ workspaceDir: "/workspaces/main/" }), PLACE);

    expect(bound).toEqual({
      ok: true,
      turn: { ...turn(), workspaceDir: "/workspaces/main" },
    });
  });

  it("does not repeat fast mode the turn was handed as on, and keeps off and the chat's own switch", () => {
    const fastOf = (fast: Partial<SessionLastTurn>) => {
      const bound = bindLastTurnToPlace(turn(fast), PLACE);
      return bound.ok ? { fastMode: bound.turn.fastMode, chatFastMode: bound.turn.chatFastMode } : bound;
    };

    expect(fastOf({ fastMode: true })).toEqual({ fastMode: undefined, chatFastMode: undefined });
    expect(fastOf({ fastMode: false })).toEqual({ fastMode: false, chatFastMode: undefined });
    expect(fastOf({ chatFastMode: true })).toEqual({ fastMode: undefined, chatFastMode: true });
  });

  it("refuses a transcript file that is not the session's own", () => {
    for (const sessionFile of [
      "/state/agents/main/sessions/other.jsonl",
      "/state/agents/main/sessions/../../other/sessions/s-1.jsonl",
      "/elsewhere/s-1.jsonl",
      "",
    ]) {
      expect(bindLastTurnToPlace(turn({ sessionFile }), PLACE)).toEqual({
        ok: false,
        reason: "other_session_file",
      });
    }
  });

  it("refuses an agent directory that is not its agent's", () => {
    for (const agentDir of ["/state/agents/other/agent", "/state/agents/main/agent/../../other/agent", "/tmp/x"]) {
      expect(bindLastTurnToPlace(turn({ agentDir }), PLACE)).toEqual({
        ok: false,
        reason: "other_agent_dir",
      });
    }
  });

  it("refuses a workspace that is neither its agent's nor the one it inherited", () => {
    expect(bindLastTurnToPlace(turn({ workspaceDir: "/" }), PLACE)).toEqual({
      ok: false,
      reason: "other_workspace",
    });
    expect(bindLastTurnToPlace(turn({ workspaceDir: "/workspaces/main/../other" }), PLACE)).toEqual({
      ok: false,
      reason: "other_workspace",
    });
    expect(bindLastTurnToPlace(turn({ workspaceDir: "/workspaces/helper" }), PLACE).ok).toBe(true);
  });

  it("refuses another session's key, transcript or agent", () => {
    expect(bindLastTurnToPlace(turn({ sessionKey: "agent:main:chat:two" }), PLACE)).toEqual({
      ok: false,
      reason: "other_session",
    });
    expect(bindLastTurnToPlace(turn({ sessionKey: undefined }), PLACE)).toEqual({
      ok: false,
      reason: "other_session",
    });
    expect(bindLastTurnToPlace(turn({ sessionId: "s-0" }), PLACE)).toEqual({
      ok: false,
      reason: "other_transcript",
    });
    expect(bindLastTurnToPlace(turn({ agentId: "ops" }), PLACE)).toEqual({
      ok: false,
      reason: "other_agent",
    });
  });

  it("leaves an agent and an agent directory the turn did not name to the run, as the turn did", () => {
    const bound = bindLastTurnToPlace(turn({ agentId: undefined, agentDir: undefined }), PLACE);

    expect(bound.ok).toBe(true);
    expect(bound.ok && bound.turn.agentId).toBeUndefined();
    expect(bound.ok && bound.turn.agentDir).toBeUndefined();
  });
});

describe("a session's place, from its row and the configuration", () => {
  const config = { agents: { defaults: { workspace: "/workspaces/main" } } } as PlayerOneConfig;
  const storePath = path.join(SESSIONS_DIR, "sessions.json");

  it("is the row's transcript, its agent's workspace and agent directory", () => {
    const place = sessionTurnPlace({
      config,
      sessionKeys: ["agent:main:chat:one"],
      agentId: "main",
      storePath,
      entry: { sessionId: "s-1", updatedAt: 1, sessionFile: "s-1-topic-7.jsonl" },
    });

    expect(place).toEqual({
      sessionKeys: ["agent:main:chat:one"],
      sessionId: "s-1",
      agentId: "main",
      sessionFile: path.join(SESSIONS_DIR, "s-1-topic-7.jsonl"),
      workspaceDir: "/workspaces/main",
      workspaceDirs: ["/workspaces/main"],
      agentDir: resolveAgentDir(config, "main"),
    });
  });

  it("never takes a transcript from outside the agent's sessions folder", () => {
    const place = sessionTurnPlace({
      config,
      sessionKeys: ["agent:main:chat:one"],
      agentId: "main",
      storePath,
      entry: { sessionId: "s-1", updatedAt: 1, sessionFile: "../../../elsewhere/s-1.jsonl" },
    });

    expect(place.sessionFile).toBe(path.join(SESSIONS_DIR, "s-1.jsonl"));
  });

  it("adds a helper's inherited workspace, which its runs go to first", () => {
    const place = sessionTurnPlace({
      config,
      sessionKeys: ["agent:main:subagent:helper"],
      agentId: "main",
      storePath,
      entry: {
        sessionId: "s-1",
        updatedAt: 1,
        spawnedBy: "agent:main:main",
        spawnedWorkspaceDir: "/workspaces/lead",
      },
    });

    expect(place.workspaceDir).toBe("/workspaces/lead");
    expect(place.workspaceDirs).toEqual(["/workspaces/lead", "/workspaces/main"]);
  });
});
