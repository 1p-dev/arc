import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { loadSessionEntry as loadSessionEntryType } from "./session-utils.js";

const buildSessionLookup = (sessionKey: string): ReturnType<typeof loadSessionEntryType> => ({
  cfg: { session: { mainKey: "agent:main:main" } } as PlayerOneConfig,
  storePath: "/tmp/sessions.json",
  store: {} as ReturnType<typeof loadSessionEntryType>["store"],
  entry: { sessionId: `sid-${sessionKey}`, updatedAt: Date.now() },
  canonicalKey: sessionKey,
  legacyKey: undefined,
  requestedKey: sessionKey,
});

/**
 * What each session's row records of its latest turn, as the session question reads it (`sessionQuestionOrigin`,
 * `noticeOriginFor`). The real callers are chats that drove the computer: an inside turn ran exec or nodes there, and
 * production wrote that turn's start with its origin and turn-start id on the row as it started (`run.ts:464`,
 * `persistSessionTurnStart`), and the same id on its message in the transcript. An announcement holds no run, so the
 * row and the transcript's latest turn are all it reads. A key in `noOrigin` is a row that records none, and one in
 * `staleStart` a row whose start is not the transcript's latest turn: both are outside and never told.
 */
const rows = vi.hoisted(() => ({ noOrigin: new Set<string>(), staleStart: new Set<string>() }));
vi.mock("../config/sessions/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/sessions/store.js")>()),
  resolveSessionEntryByKey: (_storePath: string, sessionKey: string) => ({
    key: sessionKey,
    entry: rows.noOrigin.has(sessionKey)
      ? { sessionId: `sid-${sessionKey}` }
      : {
          sessionId: `sid-${sessionKey}`,
          lastTurnStart: { sessionId: `sid-${sessionKey}`, turnStartId: `ts-${sessionKey}`, origin: "operator" },
        },
  }),
}));
vi.mock("../sessions/turn-start-transcript.js", async (importOriginal) => {
  const isLatest = (sessionKey: string) => !rows.noOrigin.has(sessionKey) && !rows.staleStart.has(sessionKey);
  return {
    ...(await importOriginal<typeof import("../sessions/turn-start-transcript.js")>()),
    readSessionTurnStartIsLatest: isLatest,
    readSessionTurnStartCheck: (sessionKey: string) =>
      isLatest(sessionKey) ? { status: "matched" as const } : { status: "mismatched" as const },
  };
});

// The announcements go through the passive helper (steered into a running
// turn, else appended in the session lane); `sidekick-mode-entry.delivery.test.ts`
// runs the real one against a live transcript.
vi.mock("../agents/session-input/passive-entry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/session-input/passive-entry.js")>()),
  deliverPassiveSystemEntry: vi.fn(async () => "appended" as const),
}));
vi.mock("../agents/session-input/system-delivery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/session-input/system-delivery.js")>()),
  deliverSystemSessionInput: vi.fn(async () => ({ deliveryId: "delivery-1", status: "queued" })),
}));
vi.mock("../commands/agent.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../commands/agent.js")>()),
  agentCommand: vi.fn(async () => undefined),
  agentCommandFromIngress: vi.fn(async () => undefined),
}));
vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig: vi.fn(() => ({ session: { mainKey: "agent:main:main" } })),
  STATE_DIR: "/tmp/player-one-state",
}));
vi.mock("./session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-utils.js")>()),
  loadSessionEntry: vi.fn((sessionKey: string) => buildSessionLookup(sessionKey)),
}));

import { deliverPassiveSystemEntry } from "../agents/session-input/passive-entry.js";
import type { CliDeps } from "../cli/deps.js";
import type { HealthSummary } from "../commands/health.js";
import {
  listRecentNodeSessions,
  NODE_USE_RECENT_MS,
  recordNodeUse,
  resetNodeUsageForTests,
} from "../infra/node-usage.js";
import {
  readSidekickFileGrantsFromCaps,
  readSidekickModeFromCaps,
  readSidekickToolsFromCaps,
  sidekickCapsAdmitShell,
  sidekickModeLabel,
  withSidekickModeCap,
} from "../infra/sidekick-mode.js";
import {
  buildSidekickNodeContext,
  describeSidekickAccessFromCaps,
  setSidekickPromptNodeSource,
  type SidekickPromptNode,
} from "../infra/sidekick-node-prompt.js";
import { planSidekickLineEntries, SIDEKICK_ENTRY_TYPE } from "../infra/sidekick-session-lines.js";
import type { NodeEventContext } from "./server-node-events-types.js";
import { handleNodeEvent } from "./server-node-events.js";
import {
  announceSidekickConnectionChange,
  announceSidekickModeChange,
  sidekickModeRollupKey,
} from "./sidekick-mode-entry.js";

const deliverEntryMock = vi.mocked(deliverPassiveSystemEntry);

const NOW = 1_700_000_000_000;
const NODE_ID = "node-sidekick-1";

/** A stand-in for the gateway's node registry: the same object the prompt reads. */
function installNode(node: SidekickPromptNode): { nodes: SidekickPromptNode[] } {
  const nodes = [node];
  setSidekickPromptNodeSource({ listConnected: () => nodes });
  return { nodes };
}

function buildCtx(nodes: SidekickPromptNode[]): NodeEventContext {
  return {
    deps: {} as CliDeps,
    broadcast: () => {},
    nodeSendToSession: () => {},
    nodeSubscribe: () => {},
    nodeUnsubscribe: () => {},
    broadcastVoiceWakeChanged: () => {},
    addChatRun: () => {},
    removeChatRun: () => undefined,
    chatAbortControllers: new Map(),
    chatAbortedRuns: new Map(),
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    dedupe: new Map(),
    agentRunSeq: new Map(),
    getHealthCache: () => null,
    refreshHealthSnapshot: async () => ({}) as HealthSummary,
    loadGatewayModelCatalog: async () => [],
    logGateway: { warn: () => {} },
    updateNodeCaps: (nodeId, update) => {
      const node = nodes.find((candidate) => candidate.nodeId === nodeId);
      if (!node) {
        return false;
      }
      node.caps = update(node.caps ?? []);
      return true;
    },
  };
}

describe("sidekick mode change entries", () => {
  beforeEach(() => {
    resetNodeUsageForTests();
    setSidekickPromptNodeSource(null);
    deliverEntryMock.mockClear();
  });

  it("tells no chat whose row records no inside turn: the session question fails closed (T-inside-rule)", () => {
    installNode({ nodeId: NODE_ID, displayName: "WORKSTATION1", caps: ["sidekick.mode:full-access"] });
    rows.noOrigin.add("agent:main:unrecorded");
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:unrecorded", now: NOW - 5 * 60_000 });
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:recent", now: NOW - 4 * 60_000 });
    const announced = announceSidekickModeChange({
      nodeId: NODE_ID,
      mode: "observe",
      previousMode: "full-access",
      now: NOW,
    });
    expect(announced?.sessionKeys).toEqual(["agent:main:recent"]);
    rows.noOrigin.clear();
  });

  // The #208 re-check, finding 3: one reader of a session's latest turn. A row whose recorded start is not the
  // transcript's latest turn (a failed start write, or a pre-roll row) is outside here too, as it is for a turn.
  it("tells no chat whose recorded start is not its transcript's latest turn", () => {
    installNode({ nodeId: NODE_ID, displayName: "WORKSTATION1", caps: ["sidekick.mode:full-access"] });
    rows.staleStart.add("agent:main:stale");
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:stale", now: NOW - 5 * 60_000 });
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:recent", now: NOW - 4 * 60_000 });
    const announced = announceSidekickModeChange({
      nodeId: NODE_ID,
      mode: "observe",
      previousMode: "full-access",
      now: NOW,
    });
    expect(announced?.sessionKeys).toEqual(["agent:main:recent"]);
    rows.staleStart.clear();
  });

  it("writes the entry into a session that used the computer recently, and not into an old one", () => {
    installNode({ nodeId: NODE_ID, displayName: "WORKSTATION1", caps: ["sidekick.mode:full-access"] });
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:recent", now: NOW - 5 * 60_000 });
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:old", now: NOW - NODE_USE_RECENT_MS - 1 });

    const announced = announceSidekickModeChange({
      nodeId: NODE_ID,
      mode: "observe",
      previousMode: "full-access",
      now: NOW,
    });

    expect(announced?.sessionKeys).toEqual(["agent:main:recent"]);
    expect(deliverEntryMock).toHaveBeenCalledTimes(1);
    expect(deliverEntryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:recent",
        type: "sidekick-mode-changed",
        text: "Sidekick on WORKSTATION1 switched to Observe only",
        rollupKey: `sidekick-mode:${NODE_ID}`,
        modelContextLimit: 1,
      }),
    );
  });

  it("names the closed shell sessions when the computer closed them", () => {
    installNode({ nodeId: NODE_ID, displayName: "WORKSTATION1", caps: ["sidekick.mode:full-access"] });
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:main", now: NOW });

    const announced = announceSidekickModeChange({
      nodeId: NODE_ID,
      mode: "off",
      previousMode: "full-access",
      closedShellSessions: 2,
      now: NOW,
    });

    expect(announced?.text).toBe("Sidekick on WORKSTATION1 switched to Off; shell sessions closed");
  });

  it("writes nothing when the mode did not change", () => {
    installNode({ nodeId: NODE_ID, displayName: "WORKSTATION1", caps: ["sidekick.mode:observe"] });
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:main", now: NOW });

    expect(
      announceSidekickModeChange({ nodeId: NODE_ID, mode: "observe", previousMode: "observe", now: NOW }),
    ).toBeUndefined();
    expect(deliverEntryMock).not.toHaveBeenCalled();
  });

  it("writes nothing when no session used the computer recently", () => {
    installNode({ nodeId: NODE_ID, displayName: "WORKSTATION1", caps: ["sidekick.mode:full-access"] });

    expect(
      announceSidekickModeChange({ nodeId: NODE_ID, mode: "observe", previousMode: "full-access", now: NOW }),
    ).toBeUndefined();
    expect(deliverEntryMock).not.toHaveBeenCalled();
  });

  it("keys every change of one computer the same, so the model only ever sees the current mode", () => {
    installNode({ nodeId: NODE_ID, displayName: "WORKSTATION1", caps: ["sidekick.mode:full-access"] });
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:main", now: NOW });

    announceSidekickModeChange({ nodeId: NODE_ID, mode: "observe", previousMode: "full-access", now: NOW });
    announceSidekickModeChange({ nodeId: NODE_ID, mode: "control", previousMode: "observe", now: NOW + 1_000 });

    const [first, second] = deliverEntryMock.mock.calls.map(([call]) => call);
    expect(first?.rollupKey).toBe(sidekickModeRollupKey(NODE_ID));
    expect(second?.rollupKey).toBe(first?.rollupKey);
    expect(first?.modelContextLimit).toBe(1);
    expect(second?.modelContextLimit).toBe(1);
    expect(first?.text).toBe("Sidekick on WORKSTATION1 switched to Observe only");
    expect(second?.text).toBe("Sidekick on WORKSTATION1 switched to Change things");
  });
});

describe("sidekick.mode.changed node event", () => {
  beforeEach(() => {
    resetNodeUsageForTests();
    setSidekickPromptNodeSource(null);
    deliverEntryMock.mockClear();
  });

  it("tells the recent session, and the standing line and the entry agree on the mode", async () => {
    const { nodes } = installNode({
      nodeId: NODE_ID,
      displayName: "WORKSTATION1",
      caps: withSidekickModeCap([], "full-access"),
    });
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:main" });

    await handleNodeEvent(buildCtx(nodes), NODE_ID, {
      event: "sidekick.mode.changed",
      payloadJSON: JSON.stringify({ computer: "WORKSTATION1", mode: "observe", previousMode: "full-access" }),
    });

    expect(deliverEntryMock).toHaveBeenCalledTimes(1);
    const entry = deliverEntryMock.mock.calls[0]?.[0];
    expect(entry?.sessionKey).toBe("agent:main:main");
    expect(entry?.text).toBe("Sidekick on WORKSTATION1 switched to Observe only");
    // The standing prompt line is rebuilt from the registry the event just
    // updated, so both surfaces must name the same mode.
    expect(buildSidekickNodeContext()).toBe("[Sidekick on WORKSTATION1: Observe only]");
    expect(entry?.text).toContain(sidekickModeLabel("observe"));
  });

  it("writes one entry when the same mode arrives twice", async () => {
    const { nodes } = installNode({
      nodeId: NODE_ID,
      displayName: "WORKSTATION1",
      caps: withSidekickModeCap([], "full-access"),
    });
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:main" });
    const ctx = buildCtx(nodes);
    const event = {
      event: "sidekick.mode.changed",
      payloadJSON: JSON.stringify({ computer: "WORKSTATION1", mode: "observe" }),
    };

    await handleNodeEvent(ctx, NODE_ID, event);
    await handleNodeEvent(ctx, NODE_ID, event);

    expect(deliverEntryMock).toHaveBeenCalledTimes(1);
    expect(listRecentNodeSessions({ nodeId: NODE_ID })).toEqual(["agent:main:main"]);
  });
});

// The customer's timeline in #740: five `mode is now control (was control)`
// lines, each one a tick change, none of them recorded. The gateway then
// refused a shell the person had ticked and forwarded one they had unticked,
// both from the connect frame's set, until the next reconnect.
describe("sidekick.mode.changed tick changes", () => {
  const COMPUTER = "Thomas's MacBook Air";
  /** Change things, See the screen and Run commands ticked, one granted folder. */
  const CONNECTED_CAPS = [
    "vault.substitute",
    "sidekick.files:rw:Documents",
    "sidekick.mode:control",
    "sidekick.tool:screen",
    "sidekick.tool:shell",
  ];

  beforeEach(() => {
    resetNodeUsageForTests();
    setSidekickPromptNodeSource(null);
    deliverEntryMock.mockClear();
  });

  /** The node as it connected, plus the warn lines the handler writes about it. */
  function installTickedNode(caps: string[] = CONNECTED_CAPS): {
    nodes: SidekickPromptNode[];
    ctx: NodeEventContext;
    warnings: string[];
  } {
    const { nodes } = installNode({ nodeId: NODE_ID, displayName: COMPUTER, caps: [...caps] });
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:main" });
    const warnings: string[] = [];
    const ctx: NodeEventContext = {
      ...buildCtx(nodes),
      logGateway: { warn: (msg: string) => void warnings.push(msg) },
    };
    return { nodes, ctx, warnings };
  }

  function tickEvent(payload: Record<string, unknown>) {
    return {
      event: "sidekick.mode.changed",
      payloadJSON: JSON.stringify({ computer: COMPUTER, ...payload }),
    };
  }

  it("records the ticks a change moved when the mode word stays the same", async () => {
    const { nodes, ctx } = installTickedNode();
    expect(sidekickCapsAdmitShell(nodes[0]?.caps)).toBe(true);

    await handleNodeEvent(
      ctx,
      NODE_ID,
      tickEvent({
        mode: "control",
        tools: ["screen", "files"],
        previousMode: "control",
        previousTools: ["screen", "shell"],
        closedShellSessions: 1,
      }),
    );

    const caps = nodes[0]?.caps ?? [];
    expect(caps).toContain("sidekick.mode:control");
    expect(caps).toContain("sidekick.tool:files");
    expect(caps).not.toContain("sidekick.tool:shell");
    expect(readSidekickToolsFromCaps(caps)).toEqual(["screen", "files"]);
    // The exec pre-check and the standing line read the registry, so both
    // follow the tick without knowing anything about this event.
    expect(sidekickCapsAdmitShell(caps)).toBe(false);
    expect(buildSidekickNodeContext()).toBe(`[Sidekick on ${COMPUTER}: Change things: screen, files (Documents rw)]`);
  });

  it("admits the shell again the moment Run commands is re-ticked", async () => {
    // 17:58:46 in the timeline: the box went back on and the refusal stayed,
    // because the registry still held the set from the reconnect.
    const { nodes, ctx } = installTickedNode(["sidekick.mode:control", "sidekick.tool:screen"]);
    expect(sidekickCapsAdmitShell(nodes[0]?.caps)).toBe(false);

    await handleNodeEvent(
      ctx,
      NODE_ID,
      tickEvent({ mode: "control", tools: ["screen", "shell"], previousMode: "control", previousTools: ["screen"] }),
    );

    expect(readSidekickToolsFromCaps(nodes[0]?.caps)).toEqual(["screen", "shell"]);
    expect(sidekickCapsAdmitShell(nodes[0]?.caps)).toBe(true);
  });

  it("leaves no tool cap when the event says nothing is ticked", async () => {
    const { nodes, ctx } = installTickedNode();

    await handleNodeEvent(
      ctx,
      NODE_ID,
      tickEvent({ mode: "control", tools: [], previousMode: "control", previousTools: ["screen", "shell"] }),
    );

    const caps = nodes[0]?.caps ?? [];
    expect(caps.filter((cap) => cap.startsWith("sidekick.tool:"))).toEqual([]);
    expect(readSidekickToolsFromCaps(caps)).toEqual([]);
    expect(sidekickCapsAdmitShell(caps)).toBe(false);
    expect(caps).toContain("sidekick.mode:control");
  });

  it("keeps the connect frame's ticks when an older companion sends no tools field", async () => {
    // Nothing said is not nothing ticked: clearing here would refuse a shell
    // that no one had unticked.
    const { nodes, ctx } = installTickedNode();

    await handleNodeEvent(ctx, NODE_ID, tickEvent({ mode: "observe", previousMode: "control" }));

    const caps = nodes[0]?.caps ?? [];
    expect(readSidekickToolsFromCaps(caps)).toEqual(["screen", "shell"]);
    expect(readSidekickModeFromCaps(caps)).toBe("observe");
  });

  it("names the ticks that moved in the log line and in the chat", async () => {
    const { ctx, warnings } = installTickedNode();

    await handleNodeEvent(
      ctx,
      NODE_ID,
      tickEvent({
        mode: "control",
        tools: ["screen", "files"],
        previousMode: "control",
        previousTools: ["screen", "shell"],
        closedShellSessions: 1,
      }),
    );

    expect(warnings).toEqual([
      `node ${NODE_ID} Sidekick mode is now control (was control); ticks now screen, files (was screen, shell); 1 shell session(s) closed`,
    ]);
    expect(deliverEntryMock).toHaveBeenCalledTimes(1);
    expect(deliverEntryMock.mock.calls[0]?.[0]?.text).toBe(
      `Sidekick on ${COMPUTER} is still in Change things: screen, files (Documents rw); Files is now ticked, Run commands is now unticked; shell sessions closed`,
    );
  });

  it("keeps the mode wording, and says nothing, when the ticks did not move", async () => {
    const { ctx, warnings } = installTickedNode();

    await handleNodeEvent(
      ctx,
      NODE_ID,
      tickEvent({ mode: "observe", tools: ["screen"], previousMode: "control", previousTools: ["screen", "shell"] }),
    );
    await handleNodeEvent(
      ctx,
      NODE_ID,
      tickEvent({ mode: "observe", tools: ["screen"], previousMode: "observe", previousTools: ["screen"] }),
    );

    expect(warnings).toEqual([
      `node ${NODE_ID} Sidekick mode is now observe (was control)`,
      `node ${NODE_ID} Sidekick mode is now observe (was observe)`,
    ]);
    expect(deliverEntryMock).toHaveBeenCalledTimes(1);
    expect(deliverEntryMock.mock.calls[0]?.[0]?.text).toBe(`Sidekick on ${COMPUTER} switched to Observe only: screen`);
  });

  it("leaves the granted folders alone: this event carries none", async () => {
    const { nodes, ctx } = installTickedNode();
    const grantsBefore = readSidekickFileGrantsFromCaps(nodes[0]?.caps);

    await handleNodeEvent(
      ctx,
      NODE_ID,
      tickEvent({
        mode: "control",
        tools: ["screen", "files"],
        previousMode: "control",
        previousTools: ["screen", "shell"],
      }),
    );

    const caps = nodes[0]?.caps ?? [];
    expect(caps).toContain("sidekick.files:rw:Documents");
    expect(caps).toContain("vault.substitute");
    expect(readSidekickFileGrantsFromCaps(caps)).toEqual(grantsBefore);
    expect(readSidekickFileGrantsFromCaps(caps)).toEqual([{ name: "Documents", access: "rw" }]);
  });
});

describe("sidekick connect and disconnect entries", () => {
  beforeEach(() => {
    resetNodeUsageForTests();
    setSidekickPromptNodeSource(null);
    deliverEntryMock.mockClear();
  });

  it("tells the recent session the computer went, once", () => {
    // The standing line is rebuilt on the next prompt build, which for a chat
    // that is mid-turn or idle is minutes away. Until then the model reads a
    // computer it may act on that is not there any more.
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:recent", now: NOW - 60_000 });

    const announced = announceSidekickConnectionChange({
      nodeId: NODE_ID,
      connected: false,
      mode: "full-access",
      computer: "WORKSTATION1",
      now: NOW,
    });

    expect(announced?.sessionKeys).toEqual(["agent:main:recent"]);
    expect(deliverEntryMock).toHaveBeenCalledTimes(1);
    expect(deliverEntryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:recent",
        type: "sidekick-mode-changed",
        text: "Sidekick on WORKSTATION1 disconnected",
        rollupKey: sidekickModeRollupKey(NODE_ID),
        modelContextLimit: 1,
      }),
    );
  });

  it("tells no chat someone is listening to, and records the line the others now read (#810)", () => {
    // A voice turn never gets a spoken or persisted Sidekick line (operator,
    // 2026-09-24), and the line an announcement carries is what the chat's
    // next turn compares with, so that turn writes nothing more.
    installNode({
      nodeId: NODE_ID,
      displayName: "WORKSTATION1",
      caps: ["sidekick.mode:full-access", "sidekick.shell:PowerShell 7"],
    });
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:aa:typed", now: NOW });
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:voice:call-1", now: NOW });
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "voice:15551234567", now: NOW });

    const announced = announceSidekickConnectionChange({
      nodeId: NODE_ID,
      connected: true,
      mode: "full-access",
      computer: "WORKSTATION1",
      now: NOW,
    });

    expect(announced?.sessionKeys).toEqual(["agent:main:aa:typed"]);
    expect(deliverEntryMock).toHaveBeenCalledTimes(1);
    expect(deliverEntryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:aa:typed",
        data: expect.objectContaining({ line: "[Sidekick on WORKSTATION1: Full access, PowerShell 7]" }),
      }),
    );
  });

  it("names the mode the computer came back in", () => {
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:main", now: NOW });

    const announced = announceSidekickConnectionChange({
      nodeId: NODE_ID,
      connected: true,
      mode: "full-access",
      computer: "WORKSTATION1",
      now: NOW,
    });

    expect(announced?.text).toBe("Sidekick on WORKSTATION1 connected again, Full access");
  });

  it("says nothing about a node that reports no Sidekick mode", () => {
    // A headless node host has no standing line to contradict, so its socket
    // closing is not news to a conversation.
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:main", now: NOW });

    expect(announceSidekickConnectionChange({ nodeId: NODE_ID, connected: false, now: NOW })).toBeUndefined();
    expect(deliverEntryMock).not.toHaveBeenCalled();
  });

  it("says nothing when no session was using the computer", () => {
    expect(
      announceSidekickConnectionChange({ nodeId: NODE_ID, connected: false, mode: "observe", now: NOW }),
    ).toBeUndefined();
    expect(deliverEntryMock).not.toHaveBeenCalled();
  });

  it("shares the mode change's key, so a flapping computer shows one line", () => {
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:main", now: NOW });

    announceSidekickConnectionChange({
      nodeId: NODE_ID,
      connected: false,
      mode: "full-access",
      computer: "WORKSTATION1",
      now: NOW,
    });
    announceSidekickConnectionChange({
      nodeId: NODE_ID,
      connected: true,
      mode: "observe",
      computer: "WORKSTATION1",
      now: NOW + 2_000,
    });
    announceSidekickModeChange({
      nodeId: NODE_ID,
      mode: "control",
      previousMode: "observe",
      computer: "WORKSTATION1",
      now: NOW + 4_000,
    });

    const calls = deliverEntryMock.mock.calls.map(([call]) => call);
    expect(calls.map((call) => call?.text)).toEqual([
      "Sidekick on WORKSTATION1 disconnected",
      "Sidekick on WORKSTATION1 connected again, Observe only",
      "Sidekick on WORKSTATION1 switched to Change things",
    ]);
    expect(new Set(calls.map((call) => call?.rollupKey))).toEqual(new Set([sidekickModeRollupKey(NODE_ID)]));
    expect(new Set(calls.map((call) => call?.modelContextLimit))).toEqual(new Set([1]));
  });
});

// The browser extension reports its own two boxes. Read against a computer's
// four, the first live change dropped `page`, and the standing line then
// offered acting on a page the agent could not see: #740 one surface over.
describe("sidekick.mode.changed from a browser", () => {
  const BROWSER = "Brave on Windows";
  const BROWSER_CAPS = ["sidekick.surface:browser", "sidekick.mode:control", "sidekick.tool:page", "sidekick.tool:act"];

  beforeEach(() => {
    resetNodeUsageForTests();
    setSidekickPromptNodeSource(null);
    deliverEntryMock.mockClear();
  });

  function installBrowser() {
    const { nodes } = installNode({ nodeId: NODE_ID, displayName: BROWSER, caps: [...BROWSER_CAPS] });
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:main" });
    const warnings: string[] = [];
    const ctx: NodeEventContext = {
      ...buildCtx(nodes),
      logGateway: { warn: (msg: string) => void warnings.push(msg) },
    };
    return { nodes, ctx, warnings };
  }

  it("keeps the page tick when the person unticks acting, and says so in the panel's words", async () => {
    const { nodes, ctx, warnings } = installBrowser();

    await handleNodeEvent(ctx, NODE_ID, {
      event: "sidekick.mode.changed",
      payloadJSON: JSON.stringify({
        mode: "control",
        tools: ["page"],
        previousMode: "control",
        previousTools: ["page", "act"],
      }),
    });

    const caps = nodes[0]?.caps ?? [];
    expect(caps).toContain("sidekick.surface:browser");
    expect(readSidekickToolsFromCaps(caps)).toEqual(["page"]);
    expect(buildSidekickNodeContext()).toBe(`[Sidekick in ${BROWSER}: Change things: page]`);
    expect(warnings.join("\n")).toContain("ticks now page (was page, act)");
    const entry = String(deliverEntryMock.mock.calls[0]?.[0]?.text ?? "");
    expect(entry).toContain(`Sidekick in ${BROWSER} is still in Change things: page; Act on the page is now unticked`);
  });

  it("writes nothing when a browser re-sends the ticks it already has", async () => {
    const { nodes, ctx } = installBrowser();

    await handleNodeEvent(ctx, NODE_ID, {
      event: "sidekick.mode.changed",
      payloadJSON: JSON.stringify({ mode: "control", tools: ["act", "page"] }),
    });

    expect(readSidekickToolsFromCaps(nodes[0]?.caps)).toEqual(["page", "act"]);
    expect(deliverEntryMock).not.toHaveBeenCalled();
  });

  it("never lets a mode change hand a browser a computer's tick", async () => {
    const { nodes, ctx } = installBrowser();

    await handleNodeEvent(ctx, NODE_ID, {
      event: "sidekick.mode.changed",
      payloadJSON: JSON.stringify({ mode: "control", tools: ["page", "act", "shell", "files"] }),
    });

    const caps = nodes[0]?.caps ?? [];
    expect(caps).not.toContain("sidekick.tool:shell");
    expect(caps).not.toContain("sidekick.tool:files");
    expect(sidekickCapsAdmitShell(caps)).toBe(false);
  });
});

// A Linux server connects in Full access and declares the shell and Files verbs
// and nothing else: a system service has no screen. The line and the entry that
// announces a change take their tools from what the computer ticked, never from
// what its mode could offer (security review 2026-11-12, finding 7).
describe("sidekick.mode.changed from a Linux server", () => {
  const SERVER = "web-01";
  const SERVER_CAPS = [
    "sidekick.mode:full-access",
    "sidekick.shell:bash",
    "sidekick.account:sidekick",
    "sidekick.sudo:all",
    "sidekick.tool:shell",
    "sidekick.tool:files",
  ];
  const SCREEN_OR_INPUT = /screen|act\b|tabs|page|See the|Act on/i;

  beforeEach(() => {
    resetNodeUsageForTests();
    setSidekickPromptNodeSource(null);
    deliverEntryMock.mockClear();
  });

  function installServer() {
    const { nodes } = installNode({ nodeId: NODE_ID, displayName: SERVER, caps: [...SERVER_CAPS] });
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:main" });
    return { nodes, ctx: buildCtx(nodes) };
  }

  const entryTexts = () => deliverEntryMock.mock.calls.map((call) => String(call[0]?.text ?? ""));

  it("names the shell, the account and the sudo and no tool the server never had", () => {
    installServer();
    expect(buildSidekickNodeContext()).toBe(
      `[Sidekick on ${SERVER}: Full access, bash, as sidekick, sudo without a password]`,
    );
  });

  it("lists what the server ticked when it is moved to Change things, and Full access again says no tool", async () => {
    const { nodes, ctx } = installServer();

    await handleNodeEvent(ctx, NODE_ID, {
      event: "sidekick.mode.changed",
      payloadJSON: JSON.stringify({
        mode: "control",
        tools: ["shell", "files"],
        previousMode: "full-access",
        previousTools: ["shell", "files"],
      }),
    });
    // Change things offers all four tools; the server ticked two.
    expect(readSidekickToolsFromCaps(nodes[0]?.caps)).toEqual(["shell", "files"]);
    expect(buildSidekickNodeContext()).toBe(
      `[Sidekick on ${SERVER}: Change things: shell, files, bash, as sidekick, sudo without a password]`,
    );
    expect(entryTexts().at(-1)).toBe(`Sidekick on ${SERVER} switched to Change things: shell, files`);

    // Nothing ticked is nothing listed: not the four tools the mode could offer.
    await handleNodeEvent(ctx, NODE_ID, {
      event: "sidekick.mode.changed",
      payloadJSON: JSON.stringify({
        mode: "control",
        tools: [],
        previousMode: "control",
        previousTools: ["shell", "files"],
      }),
    });
    expect(buildSidekickNodeContext()).toBe(
      `[Sidekick on ${SERVER}: Change things, bash, as sidekick, sudo without a password]`,
    );

    await handleNodeEvent(ctx, NODE_ID, {
      event: "sidekick.mode.changed",
      payloadJSON: JSON.stringify({
        mode: "full-access",
        tools: ["shell", "files"],
        previousMode: "control",
        previousTools: [],
      }),
    });
    expect(buildSidekickNodeContext()).toBe(
      `[Sidekick on ${SERVER}: Full access, bash, as sidekick, sudo without a password]`,
    );
    expect(entryTexts().at(-1)).toBe(`Sidekick on ${SERVER} switched to Full access`);

    for (const text of [...entryTexts(), buildSidekickNodeContext()]) {
      expect(text).not.toMatch(SCREEN_OR_INPUT);
    }
  });
});

// 2026-10-02, an agent's own note on mai: "Do not infer Sidekick's
// tab-switch permission solely from the connection line; it omitted tabs here
// even though focusing a tab succeeded." The registry on mai carried
// `sidekick.tool:tabs` (node.list, same day). The way a chat comes to hold a line
// without it is an announcement: `switched to Change things` or `connected
// again, Change things`, the mode word and no ticks, while the entry's data
// recorded the full line as said, so no later turn restated it.
describe("an announcement says what the line it records says", () => {
  const BROWSER = "Brave on Windows";
  const TABS_CAPS = [
    "sidekick.surface:browser",
    "sidekick.mode:control",
    "sidekick.tool:page",
    "sidekick.tool:act",
    "sidekick.tool:tabs",
  ];

  beforeEach(() => {
    resetNodeUsageForTests();
    setSidekickPromptNodeSource(null);
    deliverEntryMock.mockClear();
  });

  function entries() {
    return deliverEntryMock.mock.calls.map(([call]) => call);
  }

  it("names every tick when a browser moves up to Change things with tabs ticked", async () => {
    const { nodes } = installNode({
      nodeId: NODE_ID,
      displayName: BROWSER,
      caps: ["sidekick.surface:browser", "sidekick.mode:observe", "sidekick.tool:page"],
    });
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:main" });

    await handleNodeEvent(buildCtx(nodes), NODE_ID, {
      event: "sidekick.mode.changed",
      payloadJSON: JSON.stringify({
        mode: "control",
        tools: ["page", "act", "tabs"],
        previousMode: "observe",
        previousTools: ["page"],
      }),
    });

    expect(entries().map((entry) => entry?.text)).toEqual([
      `Sidekick in ${BROWSER} switched to Change things: page, act, tabs`,
    ]);
  });

  it("names every tick when a browser connects again", () => {
    installNode({ nodeId: NODE_ID, displayName: BROWSER, caps: [...TABS_CAPS] });
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:main", now: NOW });

    const announced = announceSidekickConnectionChange({
      nodeId: NODE_ID,
      connected: true,
      mode: "control",
      computer: BROWSER,
      now: NOW,
    });

    expect(announced?.text).toBe(`Sidekick in ${BROWSER} connected again, Change things: page, act, tabs`);
  });

  it("records a line only beside text that carries its access, so the next turn has nothing left unsaid", async () => {
    // The state the defect came in by: an announcement whose `data.line` the
    // next turn's comparison accepts as said. Every such entry, of every kind,
    // must carry the line's access clause in the words the model reads.
    const { nodes } = installNode({ nodeId: NODE_ID, displayName: BROWSER, caps: [...TABS_CAPS] });
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:main" });

    announceSidekickConnectionChange({ nodeId: NODE_ID, connected: true, mode: "control", computer: BROWSER });
    await handleNodeEvent(buildCtx(nodes), NODE_ID, {
      event: "sidekick.mode.changed",
      payloadJSON: JSON.stringify({ mode: "observe", tools: ["page"] }),
    });
    await handleNodeEvent(buildCtx(nodes), NODE_ID, {
      event: "sidekick.mode.changed",
      payloadJSON: JSON.stringify({ mode: "control", tools: ["page", "act", "tabs"] }),
    });
    await handleNodeEvent(buildCtx(nodes), NODE_ID, {
      event: "sidekick.mode.changed",
      payloadJSON: JSON.stringify({ mode: "control", tools: ["page", "tabs"] }),
    });

    const written = entries();
    expect(written).toHaveLength(4);
    for (const entry of written) {
      const line = (entry?.data as { line?: unknown } | undefined)?.line;
      expect(typeof line, String(entry?.text)).toBe("string");
      const access = String(line).slice(`[Sidekick in ${BROWSER}: `.length, -1);
      expect(entry?.text, "the model reads the text, never the data").toContain(access);
    }
    expect(written.at(-1)?.text).toContain(describeSidekickAccessFromCaps(nodes[0]?.caps) ?? "no access");

    // And the next turn, which reads the newest entry's recorded line, finds
    // nothing to restate.
    const transcript = written.map((entry) => ({
      playerOneSystem: { type: SIDEKICK_ENTRY_TYPE, rollupKey: entry?.rollupKey, data: entry?.data },
    }));
    expect(
      planSidekickLineEntries({
        messages: transcript,
        nodes: [
          {
            nodeId: NODE_ID,
            computer: BROWSER,
            mode: "control",
            surface: "browser",
            line: buildSidekickNodeContext(),
          },
        ],
      }),
    ).toEqual([]);
  });

  it("records no line when the registry does not hold the mode it announces, so the next turn writes it whole", () => {
    installNode({ nodeId: NODE_ID, displayName: "WORKSTATION1", caps: ["sidekick.mode:full-access"] });
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:main", now: NOW });

    announceSidekickModeChange({ nodeId: NODE_ID, mode: "observe", previousMode: "full-access", now: NOW });

    const entry = entries()[0];
    expect(entry?.text).toBe("Sidekick on WORKSTATION1 switched to Observe only");
    expect(entry?.data).not.toHaveProperty("line");
  });
});
