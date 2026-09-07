import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EasyConfig } from "../config/config.js";
import type { loadSessionEntry as loadSessionEntryType } from "./session-utils.js";

const buildSessionLookup = (sessionKey: string): ReturnType<typeof loadSessionEntryType> => ({
  cfg: { session: { mainKey: "agent:main:main" } } as EasyConfig,
  storePath: "/tmp/sessions.json",
  store: {} as ReturnType<typeof loadSessionEntryType>["store"],
  entry: { sessionId: `sid-${sessionKey}`, updatedAt: Date.now() },
  canonicalKey: sessionKey,
  legacyKey: undefined,
});

vi.mock("./system-entry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./system-entry.js")>()),
  appendSystemEntry: vi.fn(() => ({ ok: true, messageId: "msg-1" })),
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
  STATE_DIR: "/tmp/openclaw-state",
}));
vi.mock("./session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-utils.js")>()),
  loadSessionEntry: vi.fn((sessionKey: string) => buildSessionLookup(sessionKey)),
}));

import type { CliDeps } from "../cli/deps.js";
import type { HealthSummary } from "../commands/health.js";
import {
  listRecentNodeSessions,
  NODE_USE_RECENT_MS,
  recordNodeUse,
  resetNodeUsageForTests,
} from "../infra/node-usage.js";
import { riderModeLabel, withRiderModeCap } from "../infra/rider-mode.js";
import { buildRiderNodeContext, setRiderPromptNodeSource, type RiderPromptNode } from "../infra/rider-node-prompt.js";
import { announceRiderConnectionChange, announceRiderModeChange, riderModeRollupKey } from "./rider-mode-entry.js";
import type { NodeEventContext } from "./server-node-events-types.js";
import { handleNodeEvent } from "./server-node-events.js";
import { appendSystemEntry } from "./system-entry.js";

const appendSystemEntryMock = vi.mocked(appendSystemEntry);

const NOW = 1_700_000_000_000;
const NODE_ID = "node-rider-1";

/** A stand-in for the gateway's node registry: the same object the prompt reads. */
function installNode(node: RiderPromptNode): { nodes: RiderPromptNode[] } {
  const nodes = [node];
  setRiderPromptNodeSource({ listConnected: () => nodes });
  return { nodes };
}

function buildCtx(nodes: RiderPromptNode[]): NodeEventContext {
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

describe("rider mode change entries", () => {
  beforeEach(() => {
    resetNodeUsageForTests();
    setRiderPromptNodeSource(null);
    appendSystemEntryMock.mockClear();
  });

  it("writes the entry into a session that used the computer recently, and not into an old one", () => {
    installNode({ nodeId: NODE_ID, displayName: "host.example.com", caps: ["rider.mode:full-access"] });
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:recent", now: NOW - 5 * 60_000 });
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:old", now: NOW - NODE_USE_RECENT_MS - 1 });

    const announced = announceRiderModeChange({
      nodeId: NODE_ID,
      mode: "observe",
      previousMode: "full-access",
      now: NOW,
    });

    expect(announced?.sessionKeys).toEqual(["agent:main:recent"]);
    expect(appendSystemEntryMock).toHaveBeenCalledTimes(1);
    expect(appendSystemEntryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:recent",
        type: "rider-mode-changed",
        text: "Easy Rider on host.example.com switched to Observe only",
        rollupKey: `rider-mode:${NODE_ID}`,
        modelContextLimit: 1,
      }),
    );
  });

  it("names the closed shell sessions when the computer closed them", () => {
    installNode({ nodeId: NODE_ID, displayName: "host.example.com", caps: ["rider.mode:full-access"] });
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:main", now: NOW });

    const announced = announceRiderModeChange({
      nodeId: NODE_ID,
      mode: "off",
      previousMode: "full-access",
      closedShellSessions: 2,
      now: NOW,
    });

    expect(announced?.text).toBe("Easy Rider on host.example.com switched to Off; shell sessions closed");
  });

  it("writes nothing when the mode did not change", () => {
    installNode({ nodeId: NODE_ID, displayName: "host.example.com", caps: ["rider.mode:observe"] });
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:main", now: NOW });

    expect(
      announceRiderModeChange({ nodeId: NODE_ID, mode: "observe", previousMode: "observe", now: NOW }),
    ).toBeUndefined();
    expect(appendSystemEntryMock).not.toHaveBeenCalled();
  });

  it("writes nothing when no session used the computer recently", () => {
    installNode({ nodeId: NODE_ID, displayName: "host.example.com", caps: ["rider.mode:full-access"] });

    expect(
      announceRiderModeChange({ nodeId: NODE_ID, mode: "observe", previousMode: "full-access", now: NOW }),
    ).toBeUndefined();
    expect(appendSystemEntryMock).not.toHaveBeenCalled();
  });

  it("keys every change of one computer the same, so the model only ever sees the current mode", () => {
    installNode({ nodeId: NODE_ID, displayName: "host.example.com", caps: ["rider.mode:full-access"] });
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:main", now: NOW });

    announceRiderModeChange({ nodeId: NODE_ID, mode: "observe", previousMode: "full-access", now: NOW });
    announceRiderModeChange({ nodeId: NODE_ID, mode: "control", previousMode: "observe", now: NOW + 1_000 });

    const [first, second] = appendSystemEntryMock.mock.calls.map(([call]) => call);
    expect(first?.rollupKey).toBe(riderModeRollupKey(NODE_ID));
    expect(second?.rollupKey).toBe(first?.rollupKey);
    expect(first?.modelContextLimit).toBe(1);
    expect(second?.modelContextLimit).toBe(1);
    expect(first?.text).toBe("Easy Rider on host.example.com switched to Observe only");
    expect(second?.text).toBe("Easy Rider on host.example.com switched to Change things");
  });
});

describe("rider.mode.changed node event", () => {
  beforeEach(() => {
    resetNodeUsageForTests();
    setRiderPromptNodeSource(null);
    appendSystemEntryMock.mockClear();
  });

  it("tells the recent session, and the standing line and the entry agree on the mode", async () => {
    const { nodes } = installNode({
      nodeId: NODE_ID,
      displayName: "host.example.com",
      caps: withRiderModeCap([], "full-access"),
    });
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:main" });

    await handleNodeEvent(buildCtx(nodes), NODE_ID, {
      event: "rider.mode.changed",
      payloadJSON: JSON.stringify({ computer: "host.example.com", mode: "observe", previousMode: "full-access" }),
    });

    expect(appendSystemEntryMock).toHaveBeenCalledTimes(1);
    const entry = appendSystemEntryMock.mock.calls[0]?.[0];
    expect(entry?.sessionKey).toBe("agent:main:main");
    expect(entry?.text).toBe("Easy Rider on host.example.com switched to Observe only");
    // The standing prompt line is rebuilt from the registry the event just
    // updated, so both surfaces must name the same mode.
    expect(buildRiderNodeContext()).toBe("[Easy Rider on host.example.com: Observe only]");
    expect(entry?.text).toContain(riderModeLabel("observe"));
  });

  it("writes one entry when the same mode arrives twice", async () => {
    const { nodes } = installNode({
      nodeId: NODE_ID,
      displayName: "host.example.com",
      caps: withRiderModeCap([], "full-access"),
    });
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:main" });
    const ctx = buildCtx(nodes);
    const event = {
      event: "rider.mode.changed",
      payloadJSON: JSON.stringify({ computer: "host.example.com", mode: "observe" }),
    };

    await handleNodeEvent(ctx, NODE_ID, event);
    await handleNodeEvent(ctx, NODE_ID, event);

    expect(appendSystemEntryMock).toHaveBeenCalledTimes(1);
    expect(listRecentNodeSessions({ nodeId: NODE_ID })).toEqual(["agent:main:main"]);
  });
});

describe("rider connect and disconnect entries", () => {
  beforeEach(() => {
    resetNodeUsageForTests();
    setRiderPromptNodeSource(null);
    appendSystemEntryMock.mockClear();
  });

  it("tells the recent session the computer went, once", () => {
    // The standing line is rebuilt on the next prompt build, which for a chat
    // that is mid-turn or idle is minutes away. Until then the model reads a
    // computer it may act on that is not there any more.
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:recent", now: NOW - 60_000 });

    const announced = announceRiderConnectionChange({
      nodeId: NODE_ID,
      connected: false,
      mode: "full-access",
      computer: "host.example.com",
      now: NOW,
    });

    expect(announced?.sessionKeys).toEqual(["agent:main:recent"]);
    expect(appendSystemEntryMock).toHaveBeenCalledTimes(1);
    expect(appendSystemEntryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:recent",
        type: "rider-mode-changed",
        text: "Easy Rider on host.example.com disconnected",
        rollupKey: riderModeRollupKey(NODE_ID),
        modelContextLimit: 1,
      }),
    );
  });

  it("names the mode the computer came back in", () => {
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:main", now: NOW });

    const announced = announceRiderConnectionChange({
      nodeId: NODE_ID,
      connected: true,
      mode: "full-access",
      computer: "host.example.com",
      now: NOW,
    });

    expect(announced?.text).toBe("Easy Rider on host.example.com connected again, Full access");
  });

  it("says nothing about a node that reports no Easy Rider mode", () => {
    // A headless node host has no standing line to contradict, so its socket
    // closing is not news to a conversation.
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:main", now: NOW });

    expect(announceRiderConnectionChange({ nodeId: NODE_ID, connected: false, now: NOW })).toBeUndefined();
    expect(appendSystemEntryMock).not.toHaveBeenCalled();
  });

  it("says nothing when no session was using the computer", () => {
    expect(
      announceRiderConnectionChange({ nodeId: NODE_ID, connected: false, mode: "observe", now: NOW }),
    ).toBeUndefined();
    expect(appendSystemEntryMock).not.toHaveBeenCalled();
  });

  it("shares the mode change's key, so a flapping computer shows one line", () => {
    recordNodeUse({ nodeId: NODE_ID, sessionKey: "agent:main:main", now: NOW });

    announceRiderConnectionChange({
      nodeId: NODE_ID,
      connected: false,
      mode: "full-access",
      computer: "host.example.com",
      now: NOW,
    });
    announceRiderConnectionChange({
      nodeId: NODE_ID,
      connected: true,
      mode: "observe",
      computer: "host.example.com",
      now: NOW + 2_000,
    });
    announceRiderModeChange({
      nodeId: NODE_ID,
      mode: "control",
      previousMode: "observe",
      computer: "host.example.com",
      now: NOW + 4_000,
    });

    const calls = appendSystemEntryMock.mock.calls.map(([call]) => call);
    expect(calls.map((call) => call?.text)).toEqual([
      "Easy Rider on host.example.com disconnected",
      "Easy Rider on host.example.com connected again, Observe only",
      "Easy Rider on host.example.com switched to Change things",
    ]);
    expect(new Set(calls.map((call) => call?.rollupKey))).toEqual(new Set([riderModeRollupKey(NODE_ID)]));
    expect(new Set(calls.map((call) => call?.modelContextLimit))).toEqual(new Set([1]));
  });
});
