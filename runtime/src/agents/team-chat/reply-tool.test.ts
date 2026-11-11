import fs from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TeamChatRecord } from "../../sessions/team-chat.js";
import { queueTrailingTeamChatGuidance } from "../pi-embedded-runner/team-chat-guidance.js";
import { readAgentToolPolicySync } from "../tools/policy/allowlist.js";
import { teamChatReplyTool } from "./reply-tool.js";

/**
 * The reply route of an incoming team message names the tool its RECEIVER
 * holds. A coding agent holds `teammate_send` in place of `teammate`
 * (tools/policy/teammate-tools.ts); a route that told it
 * `teammate(action="send", ...)` named a tool it can neither call nor load.
 */

vi.mock("../tools/policy/allowlist.js", () => ({ readAgentToolPolicySync: vi.fn() }));

const mockedPolicy = vi.mocked(readAgentToolPolicySync);

// The policy creation stores for the coding profile, and an ordinary worker's.
const CODER = { profile: "coding", alsoAllow: ["read", "teammate_send"], deny: ["teammate"] };
const WORKER = { profile: "coding", alsoAllow: ["read", "teammate"] };

const incoming: TeamChatRecord = {
  threadId: "thread-1",
  fromAgentId: "main",
  fromSessionKey: "agent:main:main",
  toAgentId: "coder",
  toSessionKey: "agent:coder:aa:work",
  deliveryMode: "wake",
  direction: "incoming",
};

describe("the tool a team message's receiver replies with", () => {
  beforeEach(() => {
    mockedPolicy.mockReset();
  });

  it("is teammate_send for a receiver whose policy holds it in teammate's place, read by the receiver's id", () => {
    mockedPolicy.mockImplementation((agentId) => (agentId === "coder" ? CODER : WORKER));
    expect(teamChatReplyTool(incoming)).toBe("teammate_send");
    expect(teamChatReplyTool({ toAgentId: "worker" })).toBe("teammate");
    expect(mockedPolicy.mock.calls.map(([agentId]) => agentId)).toEqual(["coder", "worker"]);
  });

  it("stays teammate for every other policy, and when the policy cannot be read", () => {
    for (const policy of [
      null,
      {},
      { deny: ["teammate"] },
      { alsoAllow: ["teammate_send"] },
      { alsoAllow: ["teammate_send"], deny: ["teammate", "teammate_send"] },
      // What the reader answers when the config is unavailable.
      { deny: ["*"] },
    ]) {
      mockedPolicy.mockReturnValue(policy);
      expect(teamChatReplyTool(incoming), JSON.stringify(policy)).toBe("teammate");
    }
    mockedPolicy.mockImplementation(() => {
      throw new Error("config unreadable");
    });
    expect(teamChatReplyTool(incoming)).toBe("teammate");
    mockedPolicy.mockReset();
    expect(teamChatReplyTool(undefined)).toBe("teammate");
    expect(mockedPolicy).not.toHaveBeenCalled();
  });

  it("reaches the guidance a woken receiver is given: a coder is told teammate_send, a worker teammate", () => {
    mockedPolicy.mockImplementation((agentId) => (agentId === "coder" ? CODER : WORKER));
    const text = (message: unknown) => String((message as { content?: unknown } | undefined)?.content);

    const toCoder = queueTrailingTeamChatGuidance(() => {}, { teamChat: incoming, idempotencyKey: "d-1:guidance" });
    expect(text(toCoder)).toContain('Use teammate_send(sessionKey="agent:main:main", message="<reply>")');
    expect(text(toCoder)).not.toContain("teammate(action=");

    const toWorker = queueTrailingTeamChatGuidance(() => {}, {
      teamChat: { ...incoming, toAgentId: "worker", toSessionKey: "agent:worker:aa:work" },
      idempotencyKey: "d-2:guidance",
    });
    expect(text(toWorker)).toContain('Use teammate(action="send", sessionKey="agent:main:main", message="<reply>")');
    expect(text(toWorker)).not.toContain("teammate_send");
  });

  // The guidance entry is built in four places (a woken run, a steered run,
  // the queued post, the gateway's repair), and a builder that forgets to ask
  // would hand a coder the old route again, silently.
  it("is asked for wherever the guidance entry is built", () => {
    const builders = [
      "../pi-embedded-runner/team-chat-guidance.ts",
      "../steering.ts",
      "./post-delivery.ts",
      "../session-input/gateway.ts",
    ];
    for (const file of builders) {
      const source = fs.readFileSync(new URL(file, import.meta.url), "utf8");
      const built = source.split("buildTeamChatGuidanceSystemEntry({").length - 1;
      expect(built, file).toBe(1);
      expect(source.split("replyTool: teamChatReplyTool(").length - 1, file).toBe(1);
    }
  });
});
