import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  deliverCdpRelayEventForNode: vi.fn(),
  failCdpRelayEndpointForNode: vi.fn(async () => {}),
  announceSidekickModeChange: vi.fn(),
}));

vi.mock("../browser/cdp-relay/registry.js", () => ({
  deliverCdpRelayEventForNode: mocks.deliverCdpRelayEventForNode,
  failCdpRelayEndpointForNode: mocks.failCdpRelayEndpointForNode,
}));
vi.mock("./sidekick-mode-entry.js", () => ({
  announceSidekickModeChange: mocks.announceSidekickModeChange,
  announceSidekickConnectionChange: vi.fn(),
}));

import type { CliDeps } from "../cli/deps.js";
import type { HealthSummary } from "../commands/health.js";
import { SIDEKICK_CDP_EVENT } from "../infra/sidekick-contract.js";
import type { NodeEventContext } from "./server-node-events-types.js";
import { handleNodeEvent } from "./server-node-events.js";

/**
 * The gateway's half of the relay's event path: one `sidekick.cdp.event` carries
 * one raw CDP frame to the endpoint serving that node, and the access dropping
 * to Off ends the endpoint rather than leaving it on a detached browser.
 */

function buildCtx(overrides: Partial<NodeEventContext> = {}): NodeEventContext {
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
    ...overrides,
  };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("sidekick.cdp.event", () => {
  it("hands the raw frame to the endpoint serving that node", async () => {
    const frame = {
      method: "Page.lifecycleEvent",
      sessionId: "SESSION-1",
      params: { name: "load", frameId: "F1" },
    };
    await handleNodeEvent(buildCtx(), "node-1", {
      event: SIDEKICK_CDP_EVENT,
      payloadJSON: JSON.stringify({ payload: frame }),
    });
    expect(mocks.deliverCdpRelayEventForNode).toHaveBeenCalledWith("node-1", frame);
  });

  it("drops an event with nothing in it rather than passing a half frame on", async () => {
    for (const payloadJSON of [null, "{}", '{"payload":null}', "not json"]) {
      await handleNodeEvent(buildCtx(), "node-1", { event: SIDEKICK_CDP_EVENT, payloadJSON });
    }
    expect(mocks.deliverCdpRelayEventForNode).not.toHaveBeenCalled();
  });
});

describe("the access dropping to Off", () => {
  it("ends the relay endpoint, because the browser has already been detached", async () => {
    await handleNodeEvent(buildCtx({ updateNodeCaps: () => true }), "node-1", {
      event: "sidekick.mode.changed",
      payloadJSON: JSON.stringify({ mode: "off", previousMode: "control" }),
    });
    expect(mocks.failCdpRelayEndpointForNode).toHaveBeenCalledWith("node-1", "the person turned access off");
  });

  it("leaves the endpoint alone for a change that still admits the browser", async () => {
    await handleNodeEvent(buildCtx({ updateNodeCaps: () => true }), "node-1", {
      event: "sidekick.mode.changed",
      payloadJSON: JSON.stringify({ mode: "observe", previousMode: "control" }),
    });
    expect(mocks.failCdpRelayEndpointForNode).not.toHaveBeenCalled();
  });
});
