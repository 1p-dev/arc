import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { rawDataToString } from "../../infra/ws.js";
import type { CdpServerFrame } from "./contract.js";
import {
  deliverCdpRelayEventForNode,
  ensureCdpRelayEndpointForNode,
  failCdpRelayEndpointForNode,
  getCdpRelayEndpointForNode,
  stopAllCdpRelayEndpoints,
  stopCdpRelayEndpointForNode,
  type CdpRelayNodeInvoke,
} from "./registry.js";

/**
 * The gateway side: `browser.cdp` over `node.invoke`, one endpoint per node.
 *
 * The fake invoke here is shaped exactly like `NodeRegistry.invoke`, down to
 * answering in `payloadJSON`, because that is what the node's result frame
 * really carries.
 */

const ATTACH = {
  targetId: "TAB-1",
  sessionId: "SESSION-1",
  url: "https://example.test/",
  title: "Example",
  browser: { product: "Chrome/141.0.0.0", protocolVersion: "1.3", userAgent: "Mozilla/5.0 Chrome/141.0.0.0" },
};

type Invocation = { command: string; params: Record<string, unknown>; timeoutMs?: number };

function fakeNodeInvoke(
  options: {
    attachError?: { code: string; message: string };
    sendReply?: (message: { id: number; method: string }) => CdpServerFrame;
  } = {},
): { invoke: CdpRelayNodeInvoke; calls: Invocation[] } {
  const calls: Invocation[] = [];
  const invoke: CdpRelayNodeInvoke = async (params) => {
    const action = params.params as Record<string, unknown>;
    calls.push({
      command: params.command,
      params: action,
      ...(params.timeoutMs ? { timeoutMs: params.timeoutMs } : {}),
    });
    if (action.action === "attach") {
      if (options.attachError) {
        return { ok: false, error: options.attachError };
      }
      // A real node answers in `payloadJSON`, so the reader has to take it.
      return { ok: true, payloadJSON: JSON.stringify(ATTACH) };
    }
    if (action.action === "send") {
      const message = action.message as { id: number; method: string };
      const reply = options.sendReply?.(message) ?? { id: message.id, result: {} };
      return { ok: true, payloadJSON: JSON.stringify({ message: reply }) };
    }
    return { ok: true, payload: { ok: true } };
  };
  return { invoke, calls };
}

afterEach(async () => {
  await stopAllCdpRelayEndpoints("test finished");
});

describe("the CDP relay's gateway side", () => {
  it("calls browser.cdp with the contract's own three actions", async () => {
    const node = fakeNodeInvoke();
    const endpoint = await ensureCdpRelayEndpointForNode({
      nodeId: "node-1",
      label: "Brave on Windows",
      invoke: node.invoke,
      tabId: 17,
    });

    const socket = new WebSocket(endpoint.wsUrl);
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    const replied = new Promise<CdpServerFrame>((resolve) =>
      socket.once("message", (raw) => resolve(JSON.parse(rawDataToString(raw)) as CdpServerFrame)),
    );
    socket.send(JSON.stringify({ id: 1, method: "Page.reload", sessionId: "SESSION-1" }));
    expect((await replied).id).toBe(1);

    socket.close();
    await stopCdpRelayEndpointForNode("node-1", "the agent finished");

    expect(node.calls.map((call) => call.command)).toEqual(["browser.cdp", "browser.cdp", "browser.cdp"]);
    expect(node.calls[0]?.params).toEqual({ action: "attach", tabId: 17 });
    expect(node.calls[1]?.params).toEqual({
      action: "send",
      message: { id: 1, method: "Page.reload", sessionId: "SESSION-1" },
    });
    expect(node.calls[2]?.params).toEqual({ action: "detach" });
    expect(node.calls[0]?.timeoutMs, "attaching waits for a person, not a browser").toBeGreaterThan(
      node.calls[1]?.timeoutMs ?? 0,
    );
  });

  it("keeps one endpoint per browser, however many callers ask at once", async () => {
    const node = fakeNodeInvoke();
    const [first, second] = await Promise.all([
      ensureCdpRelayEndpointForNode({ nodeId: "node-1", label: "Brave", invoke: node.invoke }),
      ensureCdpRelayEndpointForNode({ nodeId: "node-1", label: "Brave", invoke: node.invoke }),
    ]);
    const third = await ensureCdpRelayEndpointForNode({ nodeId: "node-1", label: "Brave", invoke: node.invoke });

    expect(second).toBe(first);
    expect(third).toBe(first);
    expect(
      node.calls.filter((call) => call.params.action === "attach"),
      "one banner, one consent, one attachment",
    ).toHaveLength(1);
  });

  it("carries the extension's refusal up with its own code", async () => {
    const node = fakeNodeInvoke({
      attachError: { code: "RIDER_MODE_REFUSED", message: "choose Change things on this browser" },
    });
    await expect(
      ensureCdpRelayEndpointForNode({ nodeId: "node-1", label: "Brave", invoke: node.invoke }),
    ).rejects.toMatchObject({ code: "RIDER_MODE_REFUSED", message: "choose Change things on this browser" });
    expect(getCdpRelayEndpointForNode("node-1"), "a refused attach leaves nothing listening").toBeUndefined();
  });

  it("routes an event to its own node's endpoint and nowhere else", async () => {
    const nodeOne = fakeNodeInvoke();
    const nodeTwo = fakeNodeInvoke();
    const one = await ensureCdpRelayEndpointForNode({ nodeId: "node-1", label: "Brave", invoke: nodeOne.invoke });
    const two = await ensureCdpRelayEndpointForNode({ nodeId: "node-2", label: "Chrome", invoke: nodeTwo.invoke });
    expect(one.wsUrl).not.toBe(two.wsUrl);

    const frames: CdpServerFrame[] = [];
    const socket = new WebSocket(one.wsUrl);
    socket.on("message", (raw) => frames.push(JSON.parse(rawDataToString(raw)) as CdpServerFrame));
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });

    deliverCdpRelayEventForNode("node-1", { method: "Page.loadEventFired", sessionId: "SESSION-1", params: {} });
    deliverCdpRelayEventForNode("node-2", { method: "Page.domContentEventFired", sessionId: "SESSION-1", params: {} });
    deliverCdpRelayEventForNode("node-gone", { method: "Page.loadEventFired", sessionId: "SESSION-1", params: {} });

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(frames.map((frame) => frame.method)).toEqual(["Page.loadEventFired"]);
    socket.close();
  });

  it("fails a node's endpoint without trying to detach a browser that has gone", async () => {
    const node = fakeNodeInvoke();
    const endpoint = await ensureCdpRelayEndpointForNode({ nodeId: "node-1", label: "Brave", invoke: node.invoke });

    await failCdpRelayEndpointForNode("node-1", "the browser disconnected");

    expect(endpoint.closed).toBe(true);
    expect(endpoint.closedReason).toBe("the browser disconnected");
    expect(
      node.calls.some((call) => call.params.action === "detach"),
      "nothing to detach from",
    ).toBe(false);
    expect(getCdpRelayEndpointForNode("node-1")).toBeUndefined();
    // Failing twice is what a disconnect racing a mode change looks like.
    await failCdpRelayEndpointForNode("node-1", "again");
    expect(endpoint.closedReason).toBe("the browser disconnected");
  });
});
