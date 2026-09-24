// Which chats are told about the operator's Easy Rider computers (#810): only a
// chat whose tools can reach one, never a voice turn, never a turn that gets
// the operator's name only, and only what the chat has not been told.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EasyConfig } from "../../config/config.js";
import { setRiderPromptNodeSource } from "../../infra/rider-node-prompt.js";
import { riderModeRollupKey } from "../../infra/rider-session-lines.js";
import { buildSystemEntryMessage } from "../../sessions/system-entry.js";
import {
  execReachesRiderComputer,
  isRiderVoiceTurn,
  resolveRiderLineEntries,
  resolveRiderReach,
  riderEntriesHiddenFrom,
  riderLinesWithheld,
} from "./rider-lines.js";

const state = vi.hoisted(() => ({
  voiceCalls: new Set<string>(),
  speakBack: new Set<string>(),
  jailed: new Set<string>(["jailbot"]),
}));

vi.mock("../../voice/sessions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../voice/sessions.js")>()),
  hasActiveVoiceCall: (sessionKey: string) => state.voiceCalls.has(sessionKey),
}));
vi.mock("../../voice/conversation-modes.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../voice/conversation-modes.js")>()),
  isSpeakBackModeActive: (_agentId: string, sessionKey: string) => state.speakBack.has(sessionKey),
}));
vi.mock("../../sessions/root-session-key.js", () => ({
  resolveRootSessionKey: (sessionKey: string | null | undefined) => sessionKey ?? undefined,
}));
vi.mock("../policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../policy/local-resource-principal.js")>()),
  isAgentJailed: (agentId: string | null | undefined) => Boolean(agentId && state.jailed.has(agentId)),
  resolveAgentLocalResourcePrincipal: (agentId: string | null | undefined) =>
    agentId && state.jailed.has(agentId) ? "sandboxed" : agentId === "remote-helper" ? "none" : "local",
}));
vi.mock("../../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: (sessionKey: string | null | undefined) =>
    sessionKey?.includes(":a2a:") ? { context: null } : null,
}));

const CHAT = "agent:main:aa:0b0e4a52-2f8c-4b4c-9d56-1a3c3c1d8f00";
const PC_LINE = "[Easy Rider on Frank's PC: Full access, PowerShell 7]";
const BRAVE_LINE = "[Easy Rider in Brave on Windows: Change things: page, act]";
const BOTH = { computers: true, browsers: true };

beforeEach(() => {
  state.voiceCalls.clear();
  state.speakBack.clear();
  setRiderPromptNodeSource({
    listConnected: () => [
      { nodeId: "n-pc", displayName: "Frank's PC", caps: ["rider.mode:full-access", "rider.shell:PowerShell 7"] },
      {
        nodeId: "n-brave",
        displayName: "Brave on Windows",
        caps: ["rider.surface:browser", "rider.mode:control", "rider.tool:page", "rider.tool:act"],
      },
    ],
  });
});

afterEach(() => {
  setRiderPromptNodeSource(null);
});

function texts(entries: ReturnType<typeof resolveRiderLineEntries>): string[] {
  return entries.map((entry) => entry.text);
}

describe("resolveRiderLineEntries", () => {
  it("writes every reachable line on the first turn of an operator's chat whose tools reach both", () => {
    const entries = resolveRiderLineEntries({ transcriptMessages: [], agentId: "main", sessionKey: CHAT, reach: BOTH });

    expect(texts(entries).toSorted()).toEqual([BRAVE_LINE, PC_LINE].toSorted());
  });

  it("writes nothing without the transcript's own view, rather than restating every turn", () => {
    expect(
      resolveRiderLineEntries({ transcriptMessages: undefined, agentId: "main", sessionKey: CHAT, reach: BOTH }),
    ).toEqual([]);
  });

  it("gives a computer's line only to a chat that reaches computers, and a browser's only to one with the browser tool", () => {
    expect(
      texts(
        resolveRiderLineEntries({
          transcriptMessages: [],
          agentId: "main",
          sessionKey: CHAT,
          reach: { computers: true, browsers: false },
        }),
      ),
    ).toEqual([PC_LINE]);
    expect(
      texts(
        resolveRiderLineEntries({
          transcriptMessages: [],
          agentId: "main",
          sessionKey: CHAT,
          reach: { computers: false, browsers: true },
        }),
      ),
    ).toEqual([BRAVE_LINE]);
  });

  it("does not call a connected browser disconnected in a chat that no longer reaches it", () => {
    const told = buildSystemEntryMessage({
      type: "rider-mode-changed",
      text: BRAVE_LINE,
      rollupKey: riderModeRollupKey("n-brave"),
      data: { nodeId: "n-brave", computer: "Brave on Windows", line: BRAVE_LINE },
    });

    const entries = resolveRiderLineEntries({
      transcriptMessages: [told],
      agentId: "main",
      sessionKey: CHAT,
      reach: { computers: true, browsers: false },
    });

    expect(texts(entries)).toEqual([PC_LINE]);
  });

  it("writes nothing for a chat whose tools reach neither", () => {
    expect(
      resolveRiderLineEntries({
        transcriptMessages: [],
        agentId: "dev-fake-error",
        sessionKey: "agent:dev-fake-error:probe",
        reach: { computers: false, browsers: false },
      }),
    ).toEqual([]);
  });

  it.each([
    ["a live call on the chat (browser call, phone line, their prime and flush turns)", CHAT, {}, "call"],
    ["a per-call voice chat", "agent:main:voice:4b7f", {}, ""],
    ["the legacy voice-call extension", "voice:15551234567", { messageProvider: "voice" }, ""],
    ["speak back", CHAT, {}, "speak"],
  ])("writes nothing on a voice turn: %s", (_label, sessionKey, extra, mode) => {
    if (mode === "call") {
      state.voiceCalls.add(sessionKey);
    }
    if (mode === "speak") {
      state.speakBack.add(sessionKey);
    }

    expect(
      resolveRiderLineEntries({ transcriptMessages: [], agentId: "main", sessionKey, reach: BOTH, ...extra }),
    ).toEqual([]);
  });

  it("writes nothing where the operator's facts are withheld: a sandboxed agent, a chat another instance started", () => {
    expect(
      resolveRiderLineEntries({
        transcriptMessages: [],
        agentId: "jailbot",
        sessionKey: "agent:jailbot:aa:j1",
        reach: BOTH,
      }),
    ).toEqual([]);
    expect(
      resolveRiderLineEntries({
        transcriptMessages: [],
        agentId: "main",
        sessionKey: "agent:main:a2a:9ea5b8",
        reach: BOTH,
      }),
    ).toEqual([]);
  });
});

describe("the operator-device decider decides who is told (#810 follow-up)", () => {
  // `agents/tools/policy/operator-devices.ts` answers "can this chat reach the
  // operator's computers" for exec, the nodes tool and the browser tool. A turn
  // it denies is not told about them either, whatever its tool list says.
  const GROUP = "agent:main:telegram:acct:group:-100123";

  it("writes nothing for a channel sender who is not the owner, and writes for the owner in the same chat", () => {
    const stranger = resolveRiderLineEntries({
      transcriptMessages: [],
      agentId: "main",
      sessionKey: GROUP,
      channelId: "telegram",
      messageProvider: "telegram",
      senderIsOwner: false,
      reach: BOTH,
    });
    expect(stranger).toEqual([]);

    const owner = resolveRiderLineEntries({
      transcriptMessages: [],
      agentId: "main",
      sessionKey: GROUP,
      channelId: "telegram",
      messageProvider: "telegram",
      senderIsOwner: true,
      reach: BOTH,
    });
    expect(texts(owner).toSorted()).toEqual([BRAVE_LINE, PC_LINE].toSorted());
  });

  it("writes nothing for a helper started from a hosted chat, or for an agent with no access here", () => {
    expect(
      resolveRiderLineEntries({
        transcriptMessages: [],
        agentId: "general",
        sessionKey: "agent:general:subagent:helper-1",
        spawnedBy: "agent:main:a2a:9ea5b8",
        reach: BOTH,
      }),
    ).toEqual([]);
    expect(
      resolveRiderLineEntries({
        transcriptMessages: [],
        agentId: "remote-helper",
        sessionKey: "agent:remote-helper:aa:r1",
        reach: BOTH,
      }),
    ).toEqual([]);
  });
});

describe("riderEntriesHiddenFrom: whose model does not read the entries a chat already holds", () => {
  const GROUP = "agent:main:telegram:acct:group:-100123";

  it("hides them from every turn the decider denies", () => {
    expect(riderEntriesHiddenFrom({ sessionKey: GROUP, channelId: "telegram", senderIsOwner: false })).toBe(true);
    expect(riderEntriesHiddenFrom({ sessionKey: "agent:main:a2a:9ea5b8", senderIsOwner: true })).toBe(true);
    expect(
      riderEntriesHiddenFrom({ sessionKey: "agent:general:subagent:h1", spawnedBy: "agent:main:a2a:9ea5b8" }),
    ).toBe(true);
    expect(riderEntriesHiddenFrom({ sessionKey: "agent:jailbot:aa:j1" })).toBe(true);
  });

  it("hides them from a phone caller who is not the owner, whose turns reach the runtime as webchat", () => {
    // A phone line bound to the operator's chat: the owner's turns wrote the
    // lines there, and a stranger calling the same line must not hear them.
    state.voiceCalls.add(CHAT);
    expect(riderEntriesHiddenFrom({ sessionKey: CHAT, channelId: "webchat", senderIsOwner: false })).toBe(true);
    expect(riderEntriesHiddenFrom({ sessionKey: CHAT, channelId: "webchat", senderIsOwner: true })).toBe(false);
  });

  it("hides them from a turn a message passed on from a denied turn started, and from a phone caller by the decider", () => {
    const relayed = { id: "chain-1", hop: 2, deviceDenial: "hosted-chat" };
    expect(
      riderEntriesHiddenFrom({ sessionKey: CHAT, channelId: "webchat", senderIsOwner: true, teamChatChain: relayed }),
    ).toBe(true);
    expect(
      riderLinesWithheld({ sessionKey: CHAT, channelId: "webchat", senderIsOwner: true, teamChatChain: relayed }),
    ).toBe(true);
    // No live call registered: the telephony turn itself says it is a phone call.
    expect(
      riderLinesWithheld({ sessionKey: CHAT, channelId: "webchat", senderIsOwner: false, telephonyTurn: true }),
    ).toBe(true);
  });

  it("shows them to the owner's own turns", () => {
    expect(riderEntriesHiddenFrom({ sessionKey: GROUP, channelId: "telegram", senderIsOwner: true })).toBe(false);
    expect(riderEntriesHiddenFrom({ sessionKey: CHAT, channelId: "webchat" })).toBe(false);
  });
});

describe("isRiderVoiceTurn and riderLinesWithheld", () => {
  it("treats an ordinary typed turn in an operator's chat as a reading turn", () => {
    expect(isRiderVoiceTurn({ agentId: "main", sessionKey: CHAT })).toBe(false);
    expect(riderLinesWithheld({ sessionKey: CHAT })).toBe(false);
  });

  it("withholds from a chat the moment a call starts on it, and gives it back when the call ends", () => {
    state.voiceCalls.add(CHAT);
    expect(riderLinesWithheld({ sessionKey: CHAT })).toBe(true);
    state.voiceCalls.delete(CHAT);
    expect(riderLinesWithheld({ sessionKey: CHAT })).toBe(false);
  });

  it("works out the agent from the key when an announcement names only the chat", () => {
    expect(riderLinesWithheld({ sessionKey: "agent:jailbot:aa:j1" })).toBe(true);
  });
});

describe("resolveRiderReach and execReachesRiderComputer", () => {
  it("reaches computers through exec on a node or the nodes tool, and browsers through the browser tool", () => {
    expect(resolveRiderReach({ toolNames: new Set(["exec"]), execReachesNode: true })).toEqual({
      computers: true,
      browsers: false,
    });
    expect(resolveRiderReach({ toolNames: new Set(["exec"]), execReachesNode: false })).toEqual({
      computers: false,
      browsers: false,
    });
    expect(resolveRiderReach({ toolNames: new Set(["oc_nodes"]), execReachesNode: false })).toEqual({
      computers: true,
      browsers: false,
    });
    expect(resolveRiderReach({ toolNames: new Set(["oc_browser", "read"]), execReachesNode: true })).toEqual({
      computers: false,
      browsers: true,
    });
  });

  it("lets exec reach a computer unless the node host is denied, and still when the configured host is the node", () => {
    expect(execReachesRiderComputer(undefined, "main")).toBe(true);
    const denied = { tools: { exec: { nodeHost: "deny" } } } as unknown as EasyConfig;
    expect(execReachesRiderComputer(denied, "main")).toBe(false);
    const nodeHosted = { tools: { exec: { nodeHost: "deny", host: "node" } } } as unknown as EasyConfig;
    expect(execReachesRiderComputer(nodeHosted, "main")).toBe(true);
    const agentDenied = {
      agents: { list: [{ id: "main", tools: { exec: { nodeHost: "deny" } } }] },
    } as unknown as EasyConfig;
    expect(execReachesRiderComputer(agentDenied, "main")).toBe(false);
  });
});
