// The slots a paired computer's process streams hold against Sidekick's per-connection cap (T-59c7588d86f3): who
// holds them is named when the cap refuses an open, the holder idle longest is let go for an open that hit the cap,
// one in use never is, and a computer gone past the reconnect window leaves none held.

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
  nodeProcessStreamCountForNode,
  nodeProcessStreamSlots,
  resetNodeProcessStreamsForTests,
  type NodeProcessStreamHolder,
} from "./node-process-streams.js";
import { SIDEKICK_PROCESS_STREAM_EXIT_EVENT, SIDEKICK_STREAM_LIMIT } from "./sidekick-process-stream.js";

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
