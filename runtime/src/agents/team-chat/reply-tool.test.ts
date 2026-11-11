import fs from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SessionStore } from "../../config/sessions.js";
import type { TeamChatRecord } from "../../sessions/team-chat.js";
import { queueTrailingTeamChatGuidance } from "../pi-embedded-runner/team-chat-guidance.js";
import { readAgentToolAllowlistSync, readAgentToolPolicySync } from "../tools/policy/allowlist.js";
import {
  chooseTeammateTool,
  sessionStartsTeammates,
  teamChatReplyTool,
  teammateSendToolOfAgent,
} from "./reply-tool.js";

/**
 * Which of the two teammate tools a session takes. `teammate_send` is every
 * agent's messaging tool by default, and the full `teammate` stays where a
 * session starts others: a manager, or a chat no other session started
 * (Frank, 2026-11-11: "we can prefer teammate send for most cases"). An arc's
 * manager and its workers are often sessions of one agent, so the choice is
 * the session's, from its own row; the agent's policy only says which it may
 * hold. A coding agent holds `teammate_send` in `teammate`'s place.
 */

vi.mock("../tools/policy/allowlist.js", () => ({
  readAgentToolPolicySync: vi.fn(),
  readAgentToolAllowlistSync: vi.fn(),
}));
vi.mock("../../config/sessions.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/sessions.js")>();
  return { ...actual, SessionStore: { ...actual.SessionStore, get: vi.fn() } };
});

const mockedPolicy = vi.mocked(readAgentToolPolicySync);
const mockedAllowlist = vi.mocked(readAgentToolAllowlistSync);
const mockedRow = vi.mocked(SessionStore.get);

// The policy creation stores for the coding profile, and a worker-group agent's.
const CODER = { profile: "coding", alsoAllow: ["read", "teammate_send"], deny: ["teammate"] };
const WORKER = { profile: "coding", alsoAllow: ["read", "teammate", "teammate_send"] };
const MAIN = { profile: "full", alsoAllow: ["teammate"] };
const ALLOWLISTS: Record<string, Set<string>> = {
  coder: new Set(["read", "teammate_send"]),
  general: new Set(["read", "teammate", "teammate_send"]),
  main: new Set(["teammate"]),
};
const POLICIES: Record<string, object> = { coder: CODER, general: WORKER, main: MAIN };

const BOTH = new Set(["teammate", "teammate_send"]);
const STARTED = { spawnedBy: "agent:main:main" };

const incoming: TeamChatRecord = {
  threadId: "thread-1",
  fromAgentId: "main",
  fromSessionKey: "agent:main:main",
  toAgentId: "coder",
  toSessionKey: "agent:coder:aa:work",
  deliveryMode: "wake",
  direction: "incoming",
};

describe("which teammate tool a session takes", () => {
  it("is the one its agent holds when it holds only one, and teammate_send for a coding agent", () => {
    expect(chooseTeammateTool({ holdsSendInstead: true, allowlist: BOTH, entry: {} })).toBe("teammate_send");
    expect(chooseTeammateTool({ holdsSendInstead: false, allowlist: new Set(["teammate"]), entry: STARTED })).toBe(
      "teammate",
    );
    expect(chooseTeammateTool({ holdsSendInstead: false, allowlist: new Set(["teammate_send"]), entry: {} })).toBe(
      "teammate_send",
    );
    // Neither, or a policy that could not be read: the wording every agent had before.
    expect(chooseTeammateTool({ holdsSendInstead: false, allowlist: new Set(), entry: STARTED })).toBe("teammate");
  });

  it("for an agent that holds both: teammate where the session starts others, teammate_send everywhere else", () => {
    const pick = (entry: Parameters<typeof chooseTeammateTool>[0]["entry"]) =>
      chooseTeammateTool({ holdsSendInstead: false, allowlist: BOTH, entry });
    // The main chat, any chat no session started, and a manager, whatever its case.
    expect(pick({})).toBe("teammate");
    expect(pick(undefined)).toBe("teammate");
    expect(pick({ ...STARTED, role: " Manager" })).toBe("teammate");
    // A worker, a specialist, a helper with no role: sessions another started.
    expect(pick({ ...STARTED, role: "worker" })).toBe("teammate_send");
    expect(pick({ parentSessionKey: "agent:main:main", role: "specialist" })).toBe("teammate_send");
    expect(pick(STARTED)).toBe("teammate_send");
    // An agent with no policy holds both.
    expect(chooseTeammateTool({ holdsSendInstead: false, allowlist: null, entry: STARTED })).toBe("teammate_send");
  });

  it("keeps the one a session has already loaded, so nothing makes it load the other beside it", () => {
    const pick = (entry: Parameters<typeof chooseTeammateTool>[0]["entry"]) =>
      chooseTeammateTool({ holdsSendInstead: false, allowlist: BOTH, entry });
    expect(pick({ ...STARTED, role: "worker", loadedTools: ["teammate"] })).toBe("teammate");
    expect(pick({ role: "manager", loadedTools: ["teammate_send"] })).toBe("teammate_send");
  });

  it("a session starts others when it is a manager or no session started it", () => {
    expect(sessionStartsTeammates({})).toBe(true);
    expect(sessionStartsTeammates({ spawnedBy: " " })).toBe(true);
    expect(sessionStartsTeammates({ ...STARTED, role: "manager" })).toBe(true);
    expect(sessionStartsTeammates({ ...STARTED, role: "lead" })).toBe(false);
  });
});

describe("the tool a team message's receiver replies with", () => {
  beforeEach(() => {
    mockedPolicy.mockReset();
    mockedAllowlist.mockReset();
    mockedRow.mockReset();
    mockedPolicy.mockImplementation((agentId) => (POLICIES[agentId] ?? null) as never);
    mockedAllowlist.mockImplementation((agentId) => ALLOWLISTS[agentId] ?? new Set());
  });

  it("reads the receiver's policy by its id and its own row by its key", () => {
    mockedRow.mockImplementation((_path, key) => (key === "agent:general:subagent:w1" ? STARTED : {}) as never);
    expect(teamChatReplyTool(incoming)).toBe("teammate_send");
    expect(teamChatReplyTool({ toAgentId: "general", toSessionKey: "agent:general:subagent:w1" })).toBe(
      "teammate_send",
    );
    expect(teamChatReplyTool({ toAgentId: "general", toSessionKey: "agent:general:main" })).toBe("teammate");
    expect(teamChatReplyTool({ toAgentId: "main", toSessionKey: "agent:main:main" })).toBe("teammate");
    expect(mockedRow.mock.calls.map(([, key]) => key)).toContain("agent:general:subagent:w1");
  });

  it("stays teammate when the policy cannot be read, and with no receiver", () => {
    mockedPolicy.mockImplementation(() => {
      throw new Error("config unreadable");
    });
    expect(teamChatReplyTool(incoming)).toBe("teammate");
    expect(teamChatReplyTool(undefined)).toBe("teammate");
  });

  it("reaches the guidance a woken receiver is given: a coder and a worker are told teammate_send, a manager teammate", () => {
    mockedRow.mockImplementation(
      (_path, key) => (key === "agent:general:subagent:lead" ? { ...STARTED, role: "manager" } : STARTED) as never,
    );
    const text = (message: unknown) => String((message as { content?: unknown } | undefined)?.content);

    const toCoder = queueTrailingTeamChatGuidance(() => {}, { teamChat: incoming, idempotencyKey: "d-1:guidance" });
    expect(text(toCoder)).toContain('Use teammate_send(sessionKey="agent:main:main", message="<reply>")');
    expect(text(toCoder)).not.toContain("teammate(action=");

    const toWorker = queueTrailingTeamChatGuidance(() => {}, {
      teamChat: { ...incoming, toAgentId: "general", toSessionKey: "agent:general:subagent:w1" },
      idempotencyKey: "d-2:guidance",
    });
    expect(text(toWorker)).toContain('Use teammate_send(sessionKey="agent:main:main", message="<reply>")');

    const toManager = queueTrailingTeamChatGuidance(() => {}, {
      teamChat: { ...incoming, toAgentId: "general", toSessionKey: "agent:general:subagent:lead" },
      idempotencyKey: "d-3:guidance",
    });
    expect(text(toManager)).toContain('Use teammate(action="send", sessionKey="agent:main:main", message="<reply>")');
    expect(text(toManager)).not.toContain("teammate_send");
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

describe("the send a shared chat's reminder names", () => {
  beforeEach(() => {
    mockedAllowlist.mockReset();
    mockedAllowlist.mockImplementation((agentId) => ALLOWLISTS[agentId] ?? new Set());
  });

  it("is teammate_send for an agent that holds it, and teammate for one that holds only that", () => {
    expect(teammateSendToolOfAgent("general")).toBe("teammate_send");
    expect(teammateSendToolOfAgent("coder")).toBe("teammate_send");
    expect(teammateSendToolOfAgent("main")).toBe("teammate");
    expect(teammateSendToolOfAgent("unknown")).toBe("teammate");
  });
});
