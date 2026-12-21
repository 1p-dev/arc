import { afterEach, describe, expect, it, vi } from "vitest";
import {
  describeSlotHolders,
  hasNodeProcessStreamSlotReservation,
  nodeProcessStreamCountForNode,
  nodeProcessStreamQueueLength,
  nodeProcessStreamSlotsFor,
  notifyNodeProcessStreamNodeDisconnected,
  notifyNodeProcessStreamSlotFreed,
  notifyNodeProcessStreamSlotIdle,
  previewNodeProcessStreamWait,
  registerNodeProcessStream,
  releaseNodeProcessStreamSlotReservation,
  resetNodeProcessStreamsForTests,
  waitForNodeProcessStreamSlot,
  type NodeProcessStreamHolder,
  type NodeProcessStreamListener,
} from "./node-process-streams.js";

const NODE = "node-pc";

function makeListener(nodeId = NODE, holder?: NodeProcessStreamHolder): NodeProcessStreamListener {
  return {
    nodeId,
    onOutput: () => {},
    onExit: () => {},
    onBroken: () => {},
    ...(holder ? { holder } : {}),
  };
}

afterEach(() => {
  resetNodeProcessStreamsForTests();
});

describe("per-computer process stream FIFO queue", () => {
  it("grants waiters in strict FIFO order and emits updated queue positions", async () => {
    const releaseS1 = registerNodeProcessStream("stream-1", makeListener(NODE, { owner: "holder-1" }));
    const releaseS2 = registerNodeProcessStream("stream-2", makeListener(NODE, { owner: "holder-2" }));

    const preview = previewNodeProcessStreamWait({
      nodeId: NODE,
      computerName: "PC",
      owner: "waiter-a",
      cap: 2,
    });
    expect(preview).toMatchObject({
      waiting: true,
      info: {
        cap: 2,
        held: 2,
        position: 1,
        ahead: 0,
      },
    });

    const order: string[] = [];
    const positionsA: number[] = [];
    const positionsB: number[] = [];
    const positionsC: number[] = [];

    const waitA = waitForNodeProcessStreamSlot({
      nodeId: NODE,
      computerName: "PC",
      owner: "waiter-a",
      cap: 2,
      waitMs: 5_000,
      pollMs: 5_000,
      connected: () => true,
      onWaiting: (info) => {
        positionsA.push(info.position);
      },
    }).then((res) => {
      order.push(`a:${res.granted}`);
      return res;
    });

    const waitB = waitForNodeProcessStreamSlot({
      nodeId: NODE,
      computerName: "PC",
      owner: "waiter-b",
      cap: 2,
      waitMs: 5_000,
      pollMs: 5_000,
      connected: () => true,
      onWaiting: (info) => {
        positionsB.push(info.position);
      },
    }).then((res) => {
      order.push(`b:${res.granted}`);
      return res;
    });

    const waitC = waitForNodeProcessStreamSlot({
      nodeId: NODE,
      computerName: "PC",
      owner: "waiter-c",
      cap: 2,
      waitMs: 5_000,
      pollMs: 5_000,
      connected: () => true,
      onWaiting: (info) => {
        positionsC.push(info.position);
      },
    }).then((res) => {
      order.push(`c:${res.granted}`);
      return res;
    });

    await vi.waitFor(() => expect(nodeProcessStreamQueueLength(NODE)).toBe(3));
    expect(positionsA).toEqual([1]);
    expect(positionsB).toEqual([2]);
    expect(positionsC).toEqual([3]);

    // Freeing stream-1 grants waiter-a first, while waiter-b and waiter-c advance to positions 1 and 2.
    releaseS1();
    notifyNodeProcessStreamSlotFreed(NODE);
    const resA = await waitA;
    expect(resA).toMatchObject({ granted: true, waited: true });
    expect(hasNodeProcessStreamSlotReservation(NODE, "waiter-a")).toBe(true);
    // Registering waiter-a's real stream consumes its handoff reservation without double-counting.
    const releaseA = registerNodeProcessStream("stream-a", makeListener(NODE, { owner: "waiter-a" }));
    expect(hasNodeProcessStreamSlotReservation(NODE, "waiter-a")).toBe(false);
    expect(nodeProcessStreamCountForNode(NODE)).toBe(2);

    await vi.waitFor(() => {
      expect(positionsB.at(-1)).toBe(1);
      expect(positionsC.at(-1)).toBe(2);
    });

    // Freeing stream-2 grants waiter-b next.
    releaseS2();
    notifyNodeProcessStreamSlotFreed(NODE);
    const resB = await waitB;
    expect(resB).toMatchObject({ granted: true, waited: true });
    releaseNodeProcessStreamSlotReservation(NODE, "waiter-b");

    // Releasing waiter-b's reservation frees the slot immediately for waiter-c.
    const resC = await waitC;
    expect(resC).toMatchObject({ granted: true, waited: true });
    releaseNodeProcessStreamSlotReservation(NODE, "waiter-c");
    releaseA();
    notifyNodeProcessStreamSlotFreed(NODE);

    expect(order).toEqual(["a:true", "b:true", "c:true"]);
    expect(nodeProcessStreamQueueLength(NODE)).toBe(0);
  });

  it("never reclaims a mid-turn stream, and wakes to reclaim an idle stream as soon as it finishes its turn", async () => {
    let busy = true;
    let reclaimed = false;
    let releaseBusy: (() => void) | undefined;
    releaseBusy = registerNodeProcessStream(
      "stream-busy",
      makeListener(NODE, {
        owner: "agent:coder:busy",
        idleSince: () => (busy ? undefined : 1_000),
        reclaim: async () => {
          reclaimed = true;
          releaseBusy?.();
          notifyNodeProcessStreamSlotFreed(NODE);
        },
      }),
    );

    const granted = vi.fn();
    const waiter = waitForNodeProcessStreamSlot({
      nodeId: NODE,
      computerName: "PC",
      owner: "agent:coder:waiting",
      cap: 1,
      waitMs: 5_000,
      pollMs: 5_000,
      connected: () => true,
      onGranted: granted,
    });

    await vi.waitFor(() => expect(nodeProcessStreamQueueLength(NODE)).toBe(1));
    // While busy (mid-turn), even an explicit idle nudge must not steal the stream.
    notifyNodeProcessStreamSlotIdle(NODE);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(reclaimed).toBe(false);
    expect(granted).not.toHaveBeenCalled();

    // Once the turn ends and the stream goes idle, notifying wakes the FIFO head and reclaims it immediately.
    busy = false;
    notifyNodeProcessStreamSlotIdle(NODE);
    const result = await waiter;
    expect(result).toMatchObject({ granted: true, waited: true });
    expect(reclaimed).toBe(true);
    expect(granted).toHaveBeenCalledOnce();
    releaseNodeProcessStreamSlotReservation(NODE, "agent:coder:waiting");
  });

  it("removes aborted, timed-out, and disconnected waiters cleanly with holder details", async () => {
    const releaseS1 = registerNodeProcessStream("stream-1", makeListener(NODE, { owner: "agent:coder:one" }));
    const slots = nodeProcessStreamSlotsFor(NODE);
    expect(describeSlotHolders(slots.owners, slots.unnamed)).toContain("agent:coder:one");

    // 1. Aborted waiter leaves the queue immediately without blocking the next waiter.
    const abortAc = new AbortController();
    const abortedWait = waitForNodeProcessStreamSlot({
      nodeId: NODE,
      computerName: "PC",
      owner: "waiter-abort",
      cap: 1,
      waitMs: 5_000,
      pollMs: 5_000,
      connected: () => true,
      signal: abortAc.signal,
    });
    await vi.waitFor(() => expect(nodeProcessStreamQueueLength(NODE)).toBe(1));
    abortAc.abort();
    expect(await abortedWait).toMatchObject({ granted: false, reason: "aborted" });
    expect(nodeProcessStreamQueueLength(NODE)).toBe(0);

    // 2. Timeout fails with holder details and leaves the queue empty.
    const timedOut = await waitForNodeProcessStreamSlot({
      nodeId: NODE,
      computerName: "PC",
      owner: "waiter-timeout",
      cap: 1,
      waitMs: 40,
      pollMs: 10,
      connected: () => true,
    });
    expect(timedOut).toMatchObject({
      granted: false,
      reason: "timeout",
      message: expect.stringMatching(/agent:coder:one/),
    });
    expect(nodeProcessStreamQueueLength(NODE)).toBe(0);

    // 3. Node disconnect wakes every queued waiter promptly and empties the queue.
    let connected = true;
    const disconnectWait1 = waitForNodeProcessStreamSlot({
      nodeId: NODE,
      computerName: "PC",
      owner: "waiter-dc-1",
      cap: 1,
      waitMs: 5_000,
      pollMs: 5_000,
      connected: () => connected,
    });
    const disconnectWait2 = waitForNodeProcessStreamSlot({
      nodeId: NODE,
      computerName: "PC",
      owner: "waiter-dc-2",
      cap: 1,
      waitMs: 5_000,
      pollMs: 5_000,
      connected: () => connected,
    });
    await vi.waitFor(() => expect(nodeProcessStreamQueueLength(NODE)).toBe(2));
    connected = false;
    notifyNodeProcessStreamNodeDisconnected(NODE);
    expect(await disconnectWait1).toMatchObject({
      granted: false,
      reason: "disconnected",
      message: expect.stringMatching(/PC disconnected/),
    });
    expect(await disconnectWait2).toMatchObject({
      granted: false,
      reason: "disconnected",
      message: expect.stringMatching(/PC disconnected/),
    });
    expect(nodeProcessStreamQueueLength(NODE)).toBe(0);
    releaseS1();
  });
});
