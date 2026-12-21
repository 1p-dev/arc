// The slots a paired computer's process streams hold against Sidekick's per-connection cap: who holds them is named
// when the cap refuses an open, the holder idle longest is let go for an open that hit the cap, one in use never is,
// and a computer gone past the reconnect window leaves none held.

import { afterEach, describe, expect, it, vi } from "vitest";

const logged = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock("../logging/subsystem.js", () => {
  const record = (...args: unknown[]) => {
    logged.lines.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
  };
  const logger = { info: record, warn: record, error: record, debug: record, trace: record, child: () => logger };
  return { createSubsystemLogger: () => logger };
});

import {
  describeSlotHolders,
  openNodeProcessStream,
  type NodeProcessLaunch,
  type NodeProcessStream,
  type NodeProcessStreamDeps,
} from "./node-process-stream-client.js";
import {
  deliverNodeProcessStreamEvent,
  describeNodeProcessStreamSlots,
  hasNodeProcessStreamSlotReservation,
  nodeProcessStreamCountForNode,
  nodeProcessStreamQueueLength,
  nodeProcessStreamSlots,
  nodeProcessStreamSlotsFor,
  notifyNodeProcessStreamNodeDisconnected,
  notifyNodeProcessStreamSlotFreed,
  notifyNodeProcessStreamSlotIdle,
  previewNodeProcessStreamWait,
  registerNodeProcessStream,
  releaseNodeProcessStreamSlotReservation,
  resetNodeProcessStreamsForTests,
  resolveNodeProcessStreamLimit,
  waitForNodeProcessStreamSlot,
  type NodeProcessStreamHolder,
  type NodeProcessStreamListener,
} from "./node-process-streams.js";
import {
  parseSidekickProcessStreamLimit,
  readSidekickProcessStreamLimitFromCaps,
  readSidekickStreamLimitFromDetails,
  SIDEKICK_PROCESS_STREAM_EXIT_EVENT,
  SIDEKICK_PROCESS_STREAM_LIMIT_CAP_PREFIX,
  SIDEKICK_STREAM_LIMIT,
} from "./sidekick-process-stream.js";

const NODE = "node-pc";

/** A computer with Sidekick's cap: an open past `cap` live streams is refused as Sidekick refuses it. */
function cappedComputer(cap: number) {
  const live = new Set<string>();
  const state = { connected: true };
  const deps: NodeProcessStreamDeps = {
    connected: () => state.connected,
    reconnectWindowMs: 80,
    renewMs: 60_000,
    streamLimitWaitMs: 80,
    streamLimitPollMs: 10,
    invoke: async ({ command, params }) => {
      if (!state.connected) {
        return { ok: false, error: { code: "UNAVAILABLE", message: "node disconnected" } };
      }
      const id = (params as Record<string, unknown>).streamId as string;
      if (command === "process.stream.open") {
        if (live.size >= cap) {
          return {
            ok: false,
            error: {
              code: SIDEKICK_STREAM_LIMIT,
              message: `this connection already has ${live.size} process streams, the most it may`,
            },
          };
        }
        live.add(id);
        return { ok: true, payload: { streamId: id, pid: 100 + live.size } };
      }
      if (command === "process.stream.kill") {
        live.delete(id);
        void deliverNodeProcessStreamEvent(NODE, SIDEKICK_PROCESS_STREAM_EXIT_EVENT, {
          streamId: id,
          seq: 1,
          exitCode: null,
          signal: null,
          reason: "killed",
        });
        return { ok: true, payload: { streamId: id, ended: true } };
      }
      return { ok: true, payload: { streamId: id, offset: 0 } };
    },
  };
  return { deps, live, state };
}

/** A session holding its stream, idle since `idleSince` (undefined: in use), let go by stopping its stream. */
function session(owner: string, idleSince: number | undefined) {
  const held: { stream?: NodeProcessStream; idleSince: number | undefined; reclaimed: number } = {
    idleSince,
    reclaimed: 0,
  };
  const holder: NodeProcessStreamHolder = {
    owner,
    idleSince: () => held.idleSince,
    reclaim: async () => {
      held.reclaimed += 1;
      await held.stream?.stop();
    },
  };
  const launch: NodeProcessLaunch = { command: "agy", args: ["acp"], env: {}, cwd: "/home/sam", holder };
  return { held, launch };
}

async function openAs(deps: NodeProcessStreamDeps, one: ReturnType<typeof session>): Promise<NodeProcessStream> {
  one.held.stream = await openNodeProcessStream(deps, NODE, one.launch);
  return one.held.stream;
}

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
  logged.lines.length = 0;
});

describe("process stream slots on a paired computer", () => {
  it("names the sessions holding every slot when the cap refuses an open", async () => {
    const computer = cappedComputer(2);
    const a = session("agent:agy-pc:acp:aaaa", undefined);
    const b = session("agent:agy-pc:acp:bbbb", undefined);
    await openAs(computer.deps, a);
    await openAs(computer.deps, b);

    const refused = openNodeProcessStream(computer.deps, NODE, session("agent:agy-pc:acp:cccc", undefined).launch);
    await expect(refused).rejects.toMatchObject({ code: SIDEKICK_STREAM_LIMIT });
    await expect(refused).rejects.toThrow(
      "this connection already has 2 process streams, the most it may. This gateway's streams there are held by: " +
        "agent:agy-pc:acp:aaaa, agent:agy-pc:acp:bbbb. Stop or end one of those sessions to free a slot.",
    );
    const refusedLine = logged.lines.find((line) => line.includes("evt=process-stream-limit-refused"));
    expect(refusedLine).toContain('holders=["agent:agy-pc:acp:aaaa","agent:agy-pc:acp:bbbb"]');
  });

  it("lets go of the session idle longest for an open that hit the cap, and says which at warn", async () => {
    const computer = cappedComputer(2);
    const older = session("agent:agy-pc:acp:older", 1_000);
    const newer = session("agent:agy-pc:acp:newer", 2_000);
    await openAs(computer.deps, older);
    await openAs(computer.deps, newer);

    const next = await openAs(computer.deps, session("agent:agy-pc:acp:next", undefined));

    expect(older.held.reclaimed).toBe(1);
    expect(newer.held.reclaimed).toBe(0);
    expect(older.held.stream?.endReason()).toBe("killed");
    expect(computer.live.size).toBe(2);
    expect(nodeProcessStreamSlots()).toEqual([
      { nodeId: NODE, count: 2, owners: ["agent:agy-pc:acp:newer", "agent:agy-pc:acp:next"], unnamed: 0 },
    ]);
    const reclaimed = logged.lines.filter((line) => line.includes("evt=process-stream-slot-reclaimed"));
    expect(reclaimed).toHaveLength(1);
    expect(reclaimed[0]).toContain("owner=agent:agy-pc:acp:older");
    expect(reclaimed[0]).toContain("for=agent:agy-pc:acp:next");
    await next.stop();
  });

  it("never lets go of a session in use, nor one that cannot be let go, and refuses naming them", async () => {
    const computer = cappedComputer(2);
    const busy = session("agent:agy-pc:acp:busy", undefined);
    await openAs(computer.deps, busy);
    // A stream with no holder (a short setup helper) is counted, never reclaimed.
    await openNodeProcessStream(computer.deps, NODE, { command: "node", args: ["-e", ""], env: {} });

    await expect(
      openNodeProcessStream(computer.deps, NODE, session("agent:agy-pc:acp:next", undefined).launch),
    ).rejects.toThrow(/held by: agent:agy-pc:acp:busy, 1 more with no session named\./u);
    expect(busy.held.reclaimed).toBe(0);
    expect(nodeProcessStreamCountForNode(NODE)).toBe(2);
  });

  it("lets go of at most one session for one open, even when that freed nothing", async () => {
    // A reclaim whose slot is not free yet (here it ends nothing): the open asks again, is refused, and waits out its
    // bound rather than letting go of every idle session in turn.
    const computer = cappedComputer(2);
    const first = session("agent:agy-pc:acp:first", 1_000);
    const second = session("agent:agy-pc:acp:second", 2_000);
    await openAs(computer.deps, first);
    await openAs(computer.deps, second);
    first.held.stream = undefined;

    await expect(
      openNodeProcessStream(computer.deps, NODE, session("agent:agy-pc:acp:next", undefined).launch),
    ).rejects.toMatchObject({ code: SIDEKICK_STREAM_LIMIT });
    expect(first.held.reclaimed).toBe(1);
    expect(second.held.reclaimed).toBe(0);
  });

  it("holds nothing for a computer gone past the reconnect window", async () => {
    const computer = cappedComputer(4);
    const streams = [];
    for (const owner of ["agent:agy-pc:acp:one", "agent:agy-pc:acp:two", "agent:agy-pc:acp:three"]) {
      streams.push(await openAs(computer.deps, session(owner, 1_000)));
    }
    expect(nodeProcessStreamCountForNode(NODE)).toBe(3);

    computer.state.connected = false;
    // A write after the drop finds the computer gone, waits out the window, and gives the stream up.
    for (const stream of streams) {
      const writer = stream.stdin.getWriter();
      void writer.write(new Uint8Array([1])).catch(() => {});
      writer.releaseLock();
    }
    await Promise.all(streams.map((stream) => stream.exited));

    expect(streams.map((stream) => stream.endReason())).toEqual(["lost", "lost", "lost"]);
    expect(nodeProcessStreamCountForNode(NODE)).toBe(0);
    expect(nodeProcessStreamSlots()).toEqual([]);
  });

  it("says per computer how many streams this gateway holds and for whom", async () => {
    const computer = cappedComputer(4);
    await openNodeProcessStream(computer.deps, NODE, { command: "node", args: [], env: {} });
    expect(describeNodeProcessStreamSlots(nodeProcessStreamSlots())).toBe(
      ` Process streams on paired computers: ${NODE}: 1 of 16 (1 with no session named).`,
    );
    const one = session("agent:agy-pc:acp:one", 1_000);
    one.launch.holder = { ...one.launch.holder, owner: "agent:agy-pc:acp:one", computer: "Sam's server" };
    await openAs(computer.deps, one);

    // Named by the computer's name once a holder knows it.
    expect(describeNodeProcessStreamSlots(nodeProcessStreamSlots())).toBe(
      " Process streams on paired computers: Sam's server: 2 of 16 (agent:agy-pc:acp:one, 1 with no session named).",
    );
    expect(describeNodeProcessStreamSlots([])).toBe("");
    expect(describeSlotHolders([], 0)).toMatch(/holds none of them/u);
  });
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
    expect(resA).toMatchObject({ granted: true, waited: true, reclaimed: false });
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
    expect(resB).toMatchObject({ granted: true, waited: true, reclaimed: false });
    releaseNodeProcessStreamSlotReservation(NODE, "waiter-b");

    // Releasing waiter-b's reservation frees the slot immediately for waiter-c.
    const resC = await waitC;
    expect(resC).toMatchObject({ granted: true, waited: true, reclaimed: false });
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
    expect(result).toMatchObject({ granted: true, waited: true, reclaimed: true });
    expect(reclaimed).toBe(true);
    expect(granted).toHaveBeenCalledOnce();
    releaseNodeProcessStreamSlotReservation(NODE, "agent:coder:waiting");
  });

  it("enforces at most one reclaim per queued open across polls, steals, and openNodeProcessStream", async () => {
    // 1. Two idle holders whose reclaim frees nothing: waiter spends its single reclaim once across polls and times out.
    let reclaimA = 0;
    let reclaimB = 0;
    const relA = registerNodeProcessStream(
      "stream-noop-a",
      makeListener(NODE, {
        owner: "agent:idle:a",
        idleSince: () => 1_000,
        reclaim: async () => {
          reclaimA += 1;
        },
      }),
    );
    const relB = registerNodeProcessStream(
      "stream-noop-b",
      makeListener(NODE, {
        owner: "agent:idle:b",
        idleSince: () => 2_000,
        reclaim: async () => {
          reclaimB += 1;
        },
      }),
    );

    const timedOut = await waitForNodeProcessStreamSlot({
      nodeId: NODE,
      computerName: "PC",
      owner: "agent:waiter:noop",
      cap: 2,
      waitMs: 80,
      pollMs: 10,
      connected: () => true,
    });
    expect(timedOut).toMatchObject({ granted: false, reason: "timeout" });
    expect(reclaimA).toBe(1);
    expect(reclaimB).toBe(0);
    relA();
    relB();

    // 2. An external stream steals the freed slot after reclaim: the waiter must not reclaim a second idle session.
    let stolenReclaim1 = 0;
    let stolenReclaim2 = 0;
    let relSteal1: (() => void) | undefined;
    let relExternal: (() => void) | undefined;
    relSteal1 = registerNodeProcessStream(
      "stream-steal-1",
      makeListener(NODE, {
        owner: "agent:idle:s1",
        idleSince: () => 1_000,
        reclaim: async () => {
          stolenReclaim1 += 1;
          relSteal1?.();
          // External exec stream outside the queue immediately claims the freed slot.
          relExternal = registerNodeProcessStream("stream-ext", makeListener(NODE));
        },
      }),
    );
    const relSteal2 = registerNodeProcessStream(
      "stream-steal-2",
      makeListener(NODE, {
        owner: "agent:idle:s2",
        idleSince: () => 2_000,
        reclaim: async () => {
          stolenReclaim2 += 1;
        },
      }),
    );

    const stolenTimeout = await waitForNodeProcessStreamSlot({
      nodeId: NODE,
      computerName: "PC",
      owner: "agent:waiter:stolen",
      cap: 2,
      waitMs: 80,
      pollMs: 10,
      connected: () => true,
    });
    expect(stolenTimeout).toMatchObject({ granted: false, reason: "timeout" });
    expect(stolenReclaim1).toBe(1);
    expect(stolenReclaim2).toBe(0);
    relExternal?.();
    relSteal2();

    // 3. When the queue already spent the open's single reclaim, openNodeProcessStream must not reclaim a second one.
    const computer = cappedComputer(2);
    const first = session("agent:agy-pc:acp:q1", 1_000);
    const second = session("agent:agy-pc:acp:q2", 2_000);
    await openAs(computer.deps, first);
    await openAs(computer.deps, second);

    const slotGrant = await waitForNodeProcessStreamSlot({
      nodeId: NODE,
      computerName: "PC",
      owner: "agent:agy-pc:acp:qnext",
      cap: 2,
      waitMs: 500,
      pollMs: 10,
      connected: () => true,
    });
    expect(slotGrant).toMatchObject({ granted: true, reclaimed: true });
    expect(first.held.reclaimed).toBe(1);
    expect(second.held.reclaimed).toBe(0);

    // An external stream refills Sidekick's cap before openNodeProcessStream runs: open must NOT reclaim `second`.
    computer.live.add("external-refill");
    await expect(
      openNodeProcessStream(computer.deps, NODE, session("agent:agy-pc:acp:qnext", undefined).launch),
    ).rejects.toMatchObject({ code: SIDEKICK_STREAM_LIMIT });
    expect(second.held.reclaimed).toBe(0);
    await second.held.stream?.stop();
  });

  it("serializes concurrent callers at cap so one victim is reclaimed once, and never grants or reserves on abort", async () => {
    let victimReclaims = 0;
    let finishReclaim: (() => void) | undefined;
    const reclaimStarted = new Promise<void>((resolve) => {
      let relVictim: (() => void) | undefined;
      relVictim = registerNodeProcessStream(
        "stream-shared-victim",
        makeListener(NODE, {
          owner: "agent:idle:victim",
          idleSince: () => 1_000,
          reclaim: async () => {
            victimReclaims += 1;
            resolve();
            await new Promise<void>((done) => {
              finishReclaim = done;
            });
            relVictim?.();
            notifyNodeProcessStreamSlotFreed(NODE);
          },
        }),
      );
    });

    const ac1 = new AbortController();
    const wait1 = waitForNodeProcessStreamSlot({
      nodeId: NODE,
      computerName: "PC",
      owner: "agent:race:1",
      cap: 1,
      waitMs: 5_000,
      pollMs: 5_000,
      connected: () => true,
      signal: ac1.signal,
    });
    const wait2 = waitForNodeProcessStreamSlot({
      nodeId: NODE,
      computerName: "PC",
      owner: "agent:race:2",
      cap: 1,
      waitMs: 5_000,
      pollMs: 5_000,
      connected: () => true,
    });

    await reclaimStarted;
    // Waiter 1 aborts while reclaim is in flight: it must return aborted with zero reservation, and waiter 2 gets the slot.
    ac1.abort();
    finishReclaim?.();

    expect(await wait1).toMatchObject({ granted: false, reason: "aborted" });
    expect(hasNodeProcessStreamSlotReservation(NODE, "agent:race:1")).toBe(false);
    expect(await wait2).toMatchObject({ granted: true });
    expect(victimReclaims).toBe(1);
    releaseNodeProcessStreamSlotReservation(NODE, "agent:race:2");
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

  it("reads per-node stream limit from caps (1..256), falls back to 16, and honors higher or lower refusal details.limit until disconnect", async () => {
    expect(SIDEKICK_PROCESS_STREAM_LIMIT_CAP_PREFIX).toBe("sidekick.process:stream-limit:");

    // Bounds validation: accept integers in [1, 256] and reject nonsense values.
    for (const valid of [1, 16, 48, 256, "1", "48", "256"]) {
      expect(parseSidekickProcessStreamLimit(valid), String(valid)).toBe(Number(valid));
    }
    for (const bad of [
      0,
      -1,
      257,
      16.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "",
      "0",
      "048",
      "48x",
      " 48",
      "+48",
      null,
      undefined,
      {},
    ]) {
      expect(
        parseSidekickProcessStreamLimit(bad),
        typeof bad === "object" ? JSON.stringify(bad) : String(bad),
      ).toBeUndefined();
    }
    expect(
      readSidekickProcessStreamLimitFromCaps(["sidekick.process:stream", "sidekick.process:stream-limit:48"]),
    ).toBe(48);
    expect(
      readSidekickProcessStreamLimitFromCaps(["sidekick.process:stream", "sidekick.process:stream-limit:999"]),
    ).toBeUndefined();
    expect(readSidekickProcessStreamLimitFromCaps(["sidekick.process:stream"])).toBeUndefined();
    expect(readSidekickStreamLimitFromDetails({ limit: 48 })).toBe(48);
    expect(readSidekickStreamLimitFromDetails({ limit: 999 })).toBeUndefined();

    // 1. Node advertising 48 lets 48 open before queuing the 49th, and status/messages say 48.
    const node48 = "node-cap-48";
    const cap48 = readSidekickProcessStreamLimitFromCaps(["sidekick.process:stream-limit:48"]);
    const releases48: Array<() => void> = [];
    for (let i = 1; i <= 48; i += 1) {
      const res = await waitForNodeProcessStreamSlot({
        nodeId: node48,
        computerName: "PC-48",
        owner: `agent:c:acp:s${i}`,
        cap: cap48,
        waitMs: 500,
        pollMs: 10,
        connected: () => true,
      });
      expect(res).toMatchObject({ granted: true, waited: false });
      releases48.push(
        registerNodeProcessStream(`s48-${i}`, makeListener(node48, { owner: `agent:c:acp:s${i}`, computer: "PC-48" })),
      );
    }
    const preview49 = previewNodeProcessStreamWait({
      nodeId: node48,
      computerName: "PC-48",
      owner: "agent:c:acp:s49",
      cap: cap48,
    });
    expect(preview49).toMatchObject({
      waiting: true,
      info: { cap: 48, held: 48, position: 1, ahead: 0, message: expect.stringContaining("(48/48 streams in use)") },
    });
    expect(
      describeNodeProcessStreamSlots(nodeProcessStreamSlots(), (id) => (id === node48 ? cap48 : undefined)),
    ).toContain("PC-48: 48 of 48 (");
    for (const rel of releases48) {
      rel();
    }

    // 2. Node advertising nothing (or nonsense) stays at default 16.
    const nodeDefault = "node-cap-default";
    const nonsenseCap = readSidekickProcessStreamLimitFromCaps(["sidekick.process:stream-limit:999"]);
    expect(resolveNodeProcessStreamLimit(nodeDefault, nonsenseCap)).toBe(16);
    const releases16: Array<() => void> = [];
    for (let i = 1; i <= 16; i += 1) {
      releases16.push(registerNodeProcessStream(`s16-${i}`, makeListener(nodeDefault, { owner: `agent:d:acp:s${i}` })));
    }
    expect(
      previewNodeProcessStreamWait({ nodeId: nodeDefault, owner: "agent:d:acp:s17", cap: nonsenseCap }),
    ).toMatchObject({
      waiting: true,
      info: { cap: 16, held: 16, position: 1, ahead: 0 },
    });
    for (const rel of releases16) {
      rel();
    }

    // 3. A SIDEKICK_STREAM_LIMIT refusal carrying a higher details.limit (48) raises the node's effective limit.
    const nodeRefuseHigher = "node-refuse-48";
    const higherDeps: NodeProcessStreamDeps = {
      connected: () => true,
      reconnectWindowMs: 80,
      renewMs: 60_000,
      streamLimitWaitMs: 0,
      streamLimitPollMs: 10,
      invoke: async () => ({
        ok: false,
        error: {
          code: SIDEKICK_STREAM_LIMIT,
          message: "this connection already has 48 process streams, the most it may",
        },
        payload: { error: { code: SIDEKICK_STREAM_LIMIT, details: { limit: 48 } } },
      }),
    };
    await expect(
      openNodeProcessStream(higherDeps, nodeRefuseHigher, { command: "agy", args: [], env: {} }),
    ).rejects.toMatchObject({
      code: SIDEKICK_STREAM_LIMIT,
    });
    expect(resolveNodeProcessStreamLimit(nodeRefuseHigher)).toBe(48);
    // Disconnect clears the refusal-observed limit back to default 16.
    notifyNodeProcessStreamNodeDisconnected(nodeRefuseHigher);
    expect(resolveNodeProcessStreamLimit(nodeRefuseHigher)).toBe(16);

    // 4. Sidekick is authoritative: a refusal carrying a LOWER limit (16) than caps (48) lowers the effective limit.
    const nodeRefuseLower = "node-refuse-lower";
    const advertised48 = readSidekickProcessStreamLimitFromCaps(["sidekick.process:stream-limit:48"]);
    expect(resolveNodeProcessStreamLimit(nodeRefuseLower, advertised48)).toBe(48);
    const lowerDeps: NodeProcessStreamDeps = {
      connected: () => true,
      reconnectWindowMs: 80,
      renewMs: 60_000,
      streamLimitWaitMs: 0,
      streamLimitPollMs: 10,
      invoke: async () => ({
        ok: false,
        error: {
          code: SIDEKICK_STREAM_LIMIT,
          message: "this connection already has 16 process streams, the most it may",
        },
        payload: { error: { code: SIDEKICK_STREAM_LIMIT, details: { limit: 16 } } },
      }),
    };
    await expect(
      openNodeProcessStream(lowerDeps, nodeRefuseLower, { command: "agy", args: [], env: {} }),
    ).rejects.toMatchObject({
      code: SIDEKICK_STREAM_LIMIT,
    });
    expect(resolveNodeProcessStreamLimit(nodeRefuseLower, advertised48)).toBe(16);
    const relsLower: Array<() => void> = [];
    for (let i = 1; i <= 16; i += 1) {
      relsLower.push(
        registerNodeProcessStream(`slow-${i}`, makeListener(nodeRefuseLower, { owner: `agent:l:acp:s${i}` })),
      );
    }
    expect(
      previewNodeProcessStreamWait({ nodeId: nodeRefuseLower, owner: "agent:l:acp:s17", cap: advertised48 }),
    ).toMatchObject({
      waiting: true,
      info: { cap: 16, held: 16, position: 1, ahead: 0 },
    });
    for (const rel of relsLower) {
      rel();
    }
    // Disconnect clears the lowered observed limit so a reconnected Sidekick re-reads fresh caps.
    notifyNodeProcessStreamNodeDisconnected(nodeRefuseLower);
    expect(resolveNodeProcessStreamLimit(nodeRefuseLower, advertised48)).toBe(48);
  });
});
