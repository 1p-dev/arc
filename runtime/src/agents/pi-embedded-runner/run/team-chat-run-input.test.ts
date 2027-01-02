import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { describe, expect, it } from "vitest";
import { flowInputProvenance } from "../../../flowdown/builds/maker-origin.js";
import type { InputProvenance } from "../../../sessions/input-provenance.js";
import type { TeamChatRecord, TeamChatRunContext } from "../../../sessions/team-chat.js";
import { guardSessionManager } from "../../session-tool-result-guard-wrapper.js";
import { installIncomingTeamChatRunInputRecord } from "./team-chat-run-input.js";

const incoming: TeamChatRecord = {
  threadId: "thread-1",
  fromAgentId: "sysadmin",
  fromSessionKey: "agent:sysadmin:subagent:a2a-e5b23466",
  toAgentId: "main",
  toSessionKey: "agent:main:dashboard:23ddf091",
  deliveryMode: "wake",
  direction: "incoming",
};

const runContext: TeamChatRunContext = { record: incoming, runId: "run-42" };

function userMessage(text: string, extra: Record<string, unknown> = {}): AgentMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
    timestamp: 1_788_650_746_138,
    ...extra,
  } as unknown as AgentMessage;
}

function fakeAgent() {
  const seen: unknown[][] = [];
  const agent = {
    prompt: async (input: unknown, images?: unknown) => {
      seen.push([input, images]);
    },
  };
  return { agent, seen, original: agent.prompt };
}

function recordOf(message: unknown): unknown {
  return (message as { teamChat?: unknown }).teamChat;
}

function provenanceOf(message: unknown): unknown {
  return (message as { provenance?: unknown }).provenance;
}

const remotePeer = {
  kind: "remote_peer" as const,
  sourceChannel: "a2a",
  sourceTool: "a2a-adapter",
  continuationId: "grant-1:ctx-1",
  remoteAuthor: { kind: "human" as const, displayName: "Dana", peerId: "peer-1" },
};

describe("the run input's own team-chat record", () => {
  it("stamps the run's record onto the message pi is about to take", async () => {
    const { agent, seen } = fakeAgent();
    const remove = installIncomingTeamChatRunInputRecord({ agent, teamChat: runContext });

    await agent.prompt([userMessage("Heads up: job 703e15c2 was cancelled mid-flight.")]);

    const [messages] = seen[0] as [AgentMessage[]];
    expect(recordOf(messages[0])).toEqual({ ...incoming, runId: "run-42" });
    remove?.();
  });

  // pi's own `Agent.prompt` takes a single message as well as an array, and
  // normalises it into one. It reaches pi normalised either way.
  it("stamps a single message passed without an array", async () => {
    const { agent, seen } = fakeAgent();
    const remove = installIncomingTeamChatRunInputRecord({ agent, teamChat: runContext });

    await agent.prompt(userMessage("one message, no array"));

    const [messages] = seen[0] as [AgentMessage[]];
    expect(Array.isArray(messages)).toBe(true);
    expect(recordOf(messages[0])).toEqual({ ...incoming, runId: "run-42" });
    remove?.();
  });

  // `Agent.prompt` also takes a bare string. A caller on that arm would
  // otherwise be attributed by nothing at all, with nothing to notice it.
  it("stamps a bare string prompt, on the message pi itself would have built", async () => {
    const { agent, seen } = fakeAgent();
    const withNormalizer = Object.assign(agent, {
      normalizePromptInput: (input: unknown) => [
        { role: "user", content: [{ type: "text", text: input as string }], timestamp: 1_788_650_746_138 },
      ],
    });
    const remove = installIncomingTeamChatRunInputRecord({ agent: withNormalizer, teamChat: runContext });

    await withNormalizer.prompt("the teammate's words");

    const [messages] = seen[0] as [AgentMessage[]];
    expect(messages[0]).toMatchObject({
      role: "user",
      content: [{ type: "text", text: "the teammate's words" }],
      timestamp: 1_788_650_746_138,
    });
    expect(recordOf(messages[0])).toEqual({ ...incoming, runId: "run-42" });
    remove?.();
  });

  // ... and still stamps if pi ever stops offering one.
  it("stamps a bare string prompt with no normaliser to borrow", async () => {
    const { agent, seen } = fakeAgent();
    const remove = installIncomingTeamChatRunInputRecord({ agent, teamChat: runContext });

    await agent.prompt("the teammate's words");

    const [messages] = seen[0] as [AgentMessage[]];
    expect(messages[0]).toMatchObject({
      role: "user",
      content: [{ type: "text", text: "the teammate's words" }],
    });
    expect(recordOf(messages[0])).toEqual({ ...incoming, runId: "run-42" });
    remove?.();
  });

  // The runtime's own hidden records ride in the same array (`sendCustomMessage`
  // with `triggerTurn: false`, extension context). They are not speech and take
  // no record -- which is exactly what keeps the marker off them downstream.
  it("leaves a custom record in the same array alone", async () => {
    const { agent, seen } = fakeAgent();
    const remove = installIncomingTeamChatRunInputRecord({ agent, teamChat: runContext });

    await agent.prompt([
      {
        role: "custom",
        customType: "player-one.inbound_context",
        content: "[system] time: 10:10:13pm 5/Sep/2026 UTC [/system]",
        display: false,
        details: { source: "request_context" },
        timestamp: 1_788_650_746_137,
      } as unknown as AgentMessage,
      userMessage("the teammate's words"),
    ]);

    const [messages] = seen[0] as [AgentMessage[]];
    expect(recordOf(messages[0])).toBeUndefined();
    expect(recordOf(messages[1])).toEqual({ ...incoming, runId: "run-42" });
    remove?.();
  });

  it("never overwrites a message that already carries its own record", async () => {
    const { agent, seen } = fakeAgent();
    const other: TeamChatRecord = { ...incoming, fromAgentId: "researcher", threadId: "thread-9" };
    const remove = installIncomingTeamChatRunInputRecord({ agent, teamChat: runContext });

    await agent.prompt([userMessage("from the researcher", { teamChat: other })]);

    const [messages] = seen[0] as [AgentMessage[]];
    expect(recordOf(messages[0])).toEqual(other);
    remove?.();
  });

  it("stamps nothing for a tools-load continuation, which is not the delivery", async () => {
    const { agent, seen } = fakeAgent();
    const remove = installIncomingTeamChatRunInputRecord({ agent, teamChat: runContext });

    await agent.prompt([
      userMessage("continue after loading tools", {
        provenance: { kind: "internal_system", sourceTool: "tools_load" },
      }),
    ]);

    const [messages] = seen[0] as [AgentMessage[]];
    expect(recordOf(messages[0])).toBeUndefined();
    remove?.();
  });

  it("is not installed at all for an outgoing record or none", () => {
    const { agent, original } = fakeAgent();
    expect(installIncomingTeamChatRunInputRecord({ agent, teamChat: undefined })).toBeUndefined();
    expect(
      installIncomingTeamChatRunInputRecord({
        agent,
        teamChat: { record: { ...incoming, direction: "outgoing" } },
      }),
    ).toBeUndefined();
    expect(agent.prompt).toBe(original);
  });

  it("puts pi's own prompt back on teardown", async () => {
    const { agent, seen, original } = fakeAgent();
    const remove = installIncomingTeamChatRunInputRecord({ agent, teamChat: runContext });
    expect(agent.prompt).not.toBe(original);

    remove?.();

    expect(agent.prompt).toBe(original);
    await agent.prompt([userMessage("after teardown")]);
    const [messages] = seen[0] as [AgentMessage[]];
    expect(recordOf(messages[0])).toBeUndefined();
  });

  // The transcript must not move. The record the run input reaches persistence
  // with is the record persistence would have written itself, so the stored
  // entry is the same one, byte for byte, and `applyTeamChatToPersistedMessage`
  // on the persistence side is the no-op its own guard already provides.
  it("writes the same transcript entry as the unstamped message did", async () => {
    const persist = async (stamp: boolean) => {
      const sessionManager = SessionManager.inMemory(`run-input-persistence-${stamp ? "stamped" : "bare"}`);
      guardSessionManager(sessionManager, {
        sessionKey: `agent:main:dashboard:${stamp ? "stamped" : "bare"}`,
        clientMessageId: "teammate:toolu_01D2xn",
        inputProvenance: { kind: "inter_session", sourceSessionKey: incoming.fromSessionKey },
        teamChat: runContext,
      });
      const { agent, seen } = fakeAgent();
      const remove = stamp ? installIncomingTeamChatRunInputRecord({ agent, teamChat: runContext }) : undefined;
      await agent.prompt([userMessage("Heads up: job 703e15c2 was cancelled mid-flight.")]);
      remove?.();
      const [messages] = seen[0] as [AgentMessage[]];
      sessionManager.appendMessage(messages[0] as never);
      const entries = sessionManager.getEntries().filter((entry) => entry.type === "message");
      expect(entries).toHaveLength(1);
      return JSON.stringify((entries[0] as { message: unknown }).message);
    };

    const bare = await persist(false);
    const stamped = await persist(true);

    // The control that this comparison can fail: the bare path really does gain
    // the record at persistence, so the two sides are not trivially equal.
    expect(JSON.parse(bare).teamChat).toEqual({ ...incoming, runId: "run-42" });
    expect(stamped).toBe(bare);
  });
});

/**
 * A remote peer's author has the same gap as a teammate's record, one carrier
 * along: pi keeps its own copy of the run input, and that copy carried no
 * provenance, so the FIRST provider request of the turn that delivered the
 * peer's message would have gone out with no attribution on it at all.
 */
describe("the run input's own remote-peer provenance", () => {
  const HOSTED_OWNER: InputProvenance = {
    kind: "external_user",
    sourceChannel: "webchat",
    localAuthor: { kind: "owner" },
  };

  it("stamps the peer's author onto the message pi is about to take", async () => {
    const { agent, seen } = fakeAgent();
    const remove = installIncomingTeamChatRunInputRecord({
      agent,
      teamChat: undefined,
      inputProvenance: remotePeer,
    });

    await agent.prompt([userMessage("can you re-run the numbers?")]);

    const [messages] = seen[0] as [AgentMessage[]];
    expect(provenanceOf(messages[0])).toEqual(remotePeer);
    remove?.();
  });

  it.each<[string, InputProvenance]>([
    ["an app", { kind: "external_user", sourceChannel: "openai-http", app: { name: "Raycast" } }],
    ["a flow", flowInputProvenance({ runId: "r1", flowName: "Digest", origin: "operator" })],
    ["the owner, privately, in a chat another instance opened", HOSTED_OWNER],
  ])("stamps the provenance of %s, and the transcript entry is the one persistence writes", async (name, from) => {
    const persist = async (stamp: boolean) => {
      const sessionManager = SessionManager.inMemory(`run-input-sender-${stamp ? "stamped" : "bare"}`);
      guardSessionManager(sessionManager, {
        // A chat of its own each time: a stored message carries its number in the chat.
        sessionKey: `agent:main:dashboard:${name}-${stamp ? "stamped" : "bare"}`,
        clientMessageId: "message-1",
        inputProvenance: from,
      });
      const { agent, seen } = fakeAgent();
      const remove = stamp
        ? installIncomingTeamChatRunInputRecord({ agent, teamChat: undefined, inputProvenance: from })
        : undefined;
      await agent.prompt([userMessage("the numbers are in")]);
      remove?.();
      const [messages] = seen[0] as [AgentMessage[]];
      expect(provenanceOf(messages[0])).toEqual(stamp ? from : undefined);
      sessionManager.appendMessage(messages[0] as never);
      const [entry] = sessionManager.getEntries().filter((candidate) => candidate.type === "message");
      return (entry as { message: unknown }).message;
    };
    const bare = await persist(false);
    expect(provenanceOf(bare)).toEqual(from);
    expect(await persist(true)).toEqual(bare);
  });

  it.each<[string, InputProvenance]>([
    ["the operator's own message", { kind: "external_user", sourceChannel: "webchat" }],
    ["a scheduled task", { kind: "internal_system", sourceChannel: "cron" }],
    ["the runtime's own entry", { kind: "internal_system", sourceTool: "restart-resume" }],
    ["another session's message", { kind: "inter_session", sourceSessionKey: "agent:main:main" }],
  ])("does not install itself for %s", (_name, inputProvenance) => {
    const { agent, original } = fakeAgent();
    expect(installIncomingTeamChatRunInputRecord({ agent, teamChat: undefined, inputProvenance })).toBeUndefined();
    expect(agent.prompt).toBe(original);
  });

  it("leaves a provenance the message already carries alone", async () => {
    const { agent, seen } = fakeAgent();
    const remove = installIncomingTeamChatRunInputRecord({
      agent,
      teamChat: undefined,
      inputProvenance: remotePeer,
    });

    await agent.prompt([userMessage("already stamped", { provenance: { kind: "external_user" } })]);

    const [messages] = seen[0] as [AgentMessage[]];
    expect(provenanceOf(messages[0])).toEqual({ kind: "external_user" });
    remove?.();
  });
});
