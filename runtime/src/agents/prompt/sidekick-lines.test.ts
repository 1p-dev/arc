// Which chats are told about the operator's Sidekick computers (#810): only a
// chat whose tools can reach one, never a voice turn, never a turn that gets
// the operator's name only, and only what the chat has not been told.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { setSidekickPromptNodeSource } from "../../infra/sidekick-node-prompt.js";
import { sidekickModeRollupKey } from "../../infra/sidekick-session-lines.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { buildSystemEntryMessage } from "../../sessions/system-entry.js";
import {
  execReachesSidekickComputer,
  isSidekickVoiceTurn,
  resolveSidekickLineEntries,
  resolveSidekickReach,
  sidekickEntriesHiddenFrom,
  sidekickLinesWithheld,
} from "./sidekick-lines.js";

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
// No chat here records an origin of its own (`sessions/session-origin.ts`). The operator's chat records its latest
// turn's start with the operator's origin, as every turn writes it before any tool runs (`run.ts`,
// `persistSessionTurnStart`), and that start is its transcript's latest turn (`turn-start-transcript.ts`): what a
// question with no run (an announcement) reads, through `noticeOriginFor` (T-inside-rule).
const { OPERATOR_CHAT } = vi.hoisted(() => ({ OPERATOR_CHAT: "agent:main:aa:0b0e4a52-2f8c-4b4c-9d56-1a3c3c1d8f00" }));
vi.mock("../../sessions/session-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/session-origin.js")>()),
  readSessionOrigin: () => undefined,
  readSessionNoticeOrigin: () => undefined,
  readSessionLastTurnRecorded: (sessionKey: string) => sessionKey === OPERATOR_CHAT,
  readSessionLastTurnOrigin: (sessionKey: string) => (sessionKey === OPERATOR_CHAT ? "operator" : undefined),
  readSessionLastTurnScheduledJobs: () => ({}),
  readSessionScheduledJobs: () => ({}),
}));
vi.mock("../../sessions/turn-start-transcript.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/turn-start-transcript.js")>()),
  readSessionTurnStartIsLatest: (sessionKey: string) => sessionKey === OPERATOR_CHAT,
  readSessionTurnStartCheck: (sessionKey: string) =>
    sessionKey === OPERATOR_CHAT ? { status: "matched" as const } : { status: "mismatched" as const },
}));
vi.mock("../../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: () => undefined,
  // No job here records the scheduled jobs of the turn that created it.
  readJobScheduledJobsForSession: () => undefined,
}));

const { holdRunTurnOrigin, readTurnOrigin, resetRunTurnOriginsForTest } = await import("../turn-origin.js");

let runs = 0;

/** A turn's facts, and the run holding the origin they give when it starts (`agents/turn-origin.ts`). */
function turnRun<T extends SidekickTurnFacts>(facts: T): Omit<T, "provenance"> & { runId: string } {
  const { provenance, ...turn } = facts;
  const runId = `run-sidekick-${(runs += 1)}`;
  holdRunTurnOrigin(
    runId,
    readTurnOrigin({
      sessionKey: facts.sessionKey,
      inputProvenance: provenance,
      senderIsOwner: facts.senderIsOwner,
      ownerAuthoritySource: facts.senderIsOwner ? "connection" : undefined,
      telephonyTurn: facts.telephonyTurn,
      messageChannel: facts.channelId,
    }),
  );
  return { ...turn, runId };
}

type SidekickTurnFacts = {
  sessionKey: string;
  senderIsOwner?: boolean;
  channelId?: string;
  telephonyTurn?: boolean;
  provenance?: InputProvenance;
};

const CHAT = "agent:main:aa:0b0e4a52-2f8c-4b4c-9d56-1a3c3c1d8f00";
const PC_LINE = "[Sidekick on Frank's PC: Full access, PowerShell 7]";
const BRAVE_LINE = "[Sidekick in Brave on Windows: Change things: page, act]";
const BOTH = { computers: true, browsers: true };

beforeEach(() => {
  state.voiceCalls.clear();
  state.speakBack.clear();
  setSidekickPromptNodeSource({
    listConnected: () => [
      { nodeId: "n-pc", displayName: "Frank's PC", caps: ["sidekick.mode:full-access", "sidekick.shell:PowerShell 7"] },
      {
        nodeId: "n-brave",
        displayName: "Brave on Windows",
        caps: ["sidekick.surface:browser", "sidekick.mode:control", "sidekick.tool:page", "sidekick.tool:act"],
      },
    ],
  });
});

afterEach(() => {
  setSidekickPromptNodeSource(null);
  resetRunTurnOriginsForTest();
});

function texts(entries: ReturnType<typeof resolveSidekickLineEntries>): string[] {
  return entries.map((entry) => entry.text);
}

describe("resolveSidekickLineEntries", () => {
  it("writes every reachable line on the first turn of an operator's chat whose tools reach both", () => {
    const entries = resolveSidekickLineEntries({
      transcriptMessages: [],
      agentId: "main",
      sessionKey: CHAT,
      reach: BOTH,
    });

    expect(texts(entries).toSorted()).toEqual([BRAVE_LINE, PC_LINE].toSorted());
  });

  it("writes nothing without the transcript's own view, rather than restating every turn", () => {
    expect(
      resolveSidekickLineEntries({ transcriptMessages: undefined, agentId: "main", sessionKey: CHAT, reach: BOTH }),
    ).toEqual([]);
  });

  it("gives a computer's line only to a chat that reaches computers, and a browser's only to one with the browser tool", () => {
    expect(
      texts(
        resolveSidekickLineEntries({
          transcriptMessages: [],
          agentId: "main",
          sessionKey: CHAT,
          reach: { computers: true, browsers: false },
        }),
      ),
    ).toEqual([PC_LINE]);
    expect(
      texts(
        resolveSidekickLineEntries({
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
      type: "sidekick-mode-changed",
      text: BRAVE_LINE,
      rollupKey: sidekickModeRollupKey("n-brave"),
      data: { nodeId: "n-brave", computer: "Brave on Windows", line: BRAVE_LINE },
    });

    const entries = resolveSidekickLineEntries({
      transcriptMessages: [told],
      agentId: "main",
      sessionKey: CHAT,
      reach: { computers: true, browsers: false },
    });

    expect(texts(entries)).toEqual([PC_LINE]);
  });

  it("writes nothing for a chat whose tools reach neither", () => {
    expect(
      resolveSidekickLineEntries({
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
      resolveSidekickLineEntries({ transcriptMessages: [], agentId: "main", sessionKey, reach: BOTH, ...extra }),
    ).toEqual([]);
  });

  it("writes nothing where the operator's facts are withheld: a sandboxed agent, a chat another instance started", () => {
    expect(
      resolveSidekickLineEntries({
        transcriptMessages: [],
        agentId: "jailbot",
        sessionKey: "agent:jailbot:aa:j1",
        reach: BOTH,
      }),
    ).toEqual([]);
    expect(
      resolveSidekickLineEntries({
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

  // A group chat never reaches the devices, the owner's own message there included: others' words are in its context
  // (the inside rule, #208; Mai, 24 Nov 19:05). The owner is told in a chat of their own.
  it("writes nothing for a channel sender in a group, nor for the owner there, and writes for the owner's own chat", () => {
    const stranger = resolveSidekickLineEntries({
      transcriptMessages: [],
      agentId: "main",
      ...turnRun({ sessionKey: GROUP, channelId: "telegram", senderIsOwner: false }),
      messageProvider: "telegram",
      reach: BOTH,
    });
    expect(stranger).toEqual([]);

    const ownerInGroup = resolveSidekickLineEntries({
      transcriptMessages: [],
      agentId: "main",
      ...turnRun({ sessionKey: GROUP, channelId: "telegram", senderIsOwner: true }),
      messageProvider: "telegram",
      reach: BOTH,
    });
    expect(ownerInGroup).toEqual([]);

    const owner = resolveSidekickLineEntries({
      transcriptMessages: [],
      agentId: "main",
      ...turnRun({ sessionKey: CHAT, channelId: "webchat", senderIsOwner: true }),
      messageProvider: "webchat",
      reach: BOTH,
    });
    expect(texts(owner).toSorted()).toEqual([BRAVE_LINE, PC_LINE].toSorted());
  });

  it("writes nothing for a helper started from a hosted chat, or for an agent with no access here", () => {
    expect(
      resolveSidekickLineEntries({
        transcriptMessages: [],
        agentId: "general",
        sessionKey: "agent:general:subagent:helper-1",
        spawnedBy: "agent:main:a2a:9ea5b8",
        reach: BOTH,
      }),
    ).toEqual([]);
    expect(
      resolveSidekickLineEntries({
        transcriptMessages: [],
        agentId: "remote-helper",
        sessionKey: "agent:remote-helper:aa:r1",
        reach: BOTH,
      }),
    ).toEqual([]);
  });
});

describe("sidekickEntriesHiddenFrom: whose model does not read the entries a chat already holds", () => {
  const GROUP = "agent:main:telegram:acct:group:-100123";

  it("hides them from every turn the decider denies", () => {
    expect(sidekickEntriesHiddenFrom(turnRun({ sessionKey: GROUP, channelId: "telegram", senderIsOwner: false }))).toBe(
      true,
    );
    expect(sidekickEntriesHiddenFrom(turnRun({ sessionKey: "agent:main:a2a:9ea5b8", senderIsOwner: true }))).toBe(true);
    expect(
      sidekickEntriesHiddenFrom({ sessionKey: "agent:general:subagent:h1", spawnedBy: "agent:main:a2a:9ea5b8" }),
    ).toBe(true);
    expect(sidekickEntriesHiddenFrom({ sessionKey: "agent:jailbot:aa:j1" })).toBe(true);
  });

  it("hides them from a phone caller who is not the owner, whose turns reach the runtime as webchat", () => {
    // A phone line bound to the operator's chat: the owner's turns wrote the
    // lines there, and a stranger calling the same line must not hear them.
    state.voiceCalls.add(CHAT);
    expect(sidekickEntriesHiddenFrom(turnRun({ sessionKey: CHAT, channelId: "webchat", senderIsOwner: false }))).toBe(
      true,
    );
    expect(sidekickEntriesHiddenFrom(turnRun({ sessionKey: CHAT, channelId: "webchat", senderIsOwner: true }))).toBe(
      false,
    );
  });

  it("hides them from a turn a message passed on from an outside turn started, and from a phone caller by the decider", () => {
    // A teammate's message carrying another instance's origin, landing in the operator's chat.
    const relayed: SidekickTurnFacts = {
      sessionKey: CHAT,
      channelId: "webchat",
      senderIsOwner: true,
      provenance: { kind: "inter_session", sourceTool: "teammate", origin: "remote" },
    };
    expect(sidekickEntriesHiddenFrom(turnRun(relayed))).toBe(true);
    expect(sidekickLinesWithheld(turnRun(relayed))).toBe(true);
    // No live call registered: the telephony turn itself says it is a phone call.
    expect(
      sidekickLinesWithheld(
        turnRun({ sessionKey: CHAT, channelId: "webchat", senderIsOwner: false, telephonyTurn: true }),
      ),
    ).toBe(true);
  });

  it("shows them to the owner's own turns in a chat of their own, never in a group", () => {
    expect(sidekickEntriesHiddenFrom(turnRun({ sessionKey: GROUP, channelId: "telegram", senderIsOwner: true }))).toBe(
      true,
    );
    expect(sidekickEntriesHiddenFrom(turnRun({ sessionKey: CHAT, channelId: "webchat", senderIsOwner: true }))).toBe(
      false,
    );
    expect(sidekickEntriesHiddenFrom({ sessionKey: CHAT, channelId: "webchat" })).toBe(false);
  });
});

describe("isSidekickVoiceTurn and sidekickLinesWithheld", () => {
  it("treats an ordinary typed turn in an operator's chat as a reading turn", () => {
    expect(isSidekickVoiceTurn({ agentId: "main", sessionKey: CHAT })).toBe(false);
    expect(sidekickLinesWithheld({ sessionKey: CHAT })).toBe(false);
  });

  it("withholds from a chat the moment a call starts on it, and gives it back when the call ends", () => {
    state.voiceCalls.add(CHAT);
    expect(sidekickLinesWithheld({ sessionKey: CHAT })).toBe(true);
    state.voiceCalls.delete(CHAT);
    expect(sidekickLinesWithheld({ sessionKey: CHAT })).toBe(false);
  });

  it("works out the agent from the key when an announcement names only the chat", () => {
    expect(sidekickLinesWithheld({ sessionKey: "agent:jailbot:aa:j1" })).toBe(true);
  });
});

describe("resolveSidekickReach and execReachesSidekickComputer", () => {
  it("reaches computers through exec on a node or the nodes tool, and browsers through the browser tool", () => {
    expect(resolveSidekickReach({ toolNames: new Set(["exec"]), execReachesNode: true })).toEqual({
      computers: true,
      browsers: false,
    });
    expect(resolveSidekickReach({ toolNames: new Set(["exec"]), execReachesNode: false })).toEqual({
      computers: false,
      browsers: false,
    });
    expect(resolveSidekickReach({ toolNames: new Set(["oc_nodes"]), execReachesNode: false })).toEqual({
      computers: true,
      browsers: false,
    });
    expect(resolveSidekickReach({ toolNames: new Set(["oc_browser", "read"]), execReachesNode: true })).toEqual({
      computers: false,
      browsers: true,
    });
  });

  it("lets exec reach a computer unless the node host is denied, and still when the configured host is the node", () => {
    expect(execReachesSidekickComputer(undefined, "main")).toBe(true);
    const denied = { tools: { exec: { nodeHost: "deny" } } } as unknown as PlayerOneConfig;
    expect(execReachesSidekickComputer(denied, "main")).toBe(false);
    const nodeHosted = { tools: { exec: { nodeHost: "deny", host: "node" } } } as unknown as PlayerOneConfig;
    expect(execReachesSidekickComputer(nodeHosted, "main")).toBe(true);
    const agentDenied = {
      agents: { list: [{ id: "main", tools: { exec: { nodeHost: "deny" } } }] },
    } as unknown as PlayerOneConfig;
    expect(execReachesSidekickComputer(agentDenied, "main")).toBe(false);
  });
});
