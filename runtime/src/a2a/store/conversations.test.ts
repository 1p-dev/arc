import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type A2aTestEnvironment, createA2aTestEnvironment } from "../a2a.test-helpers.js";
import { a2aContextKey, a2aTaskKey } from "../conversation/correlation.js";
import { A2A_MAX_CAUSAL_HOPS } from "../conversation/hop-guard.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE, type A2aReturnRoute } from "../conversation/return-route.js";
import {
  advanceA2aContextChain,
  findA2aContext,
  getA2aContext,
  listA2aContextsForGrant,
  listA2aContextsForSession,
  markA2aContextDeleted,
  markA2aContextsRevoked,
  openA2aContext,
  recordA2aContextChain,
  resetA2aContextChain,
} from "./contexts.js";
import {
  bindA2aTaskToLocalJob,
  findA2aTask,
  getA2aTask,
  listA2aTasksForContext,
  markA2aTaskCancelRequested,
  recordA2aTaskState,
  touchA2aTask,
} from "./tasks.js";

/**
 * The durable route between a peer's conversation and a local chat.
 *
 * The case that BITES is `keeps two reciprocal conversations apart when both
 * sides choose the same ids`: the peer picks its own context, task and message
 * ids, two approved grants may pick the same ones, and a store keyed on the bare
 * id would hand one grant's reply to the other grant's chat. Every key here is
 * grant-scoped, so the separation is a property of the schema.
 *
 * The pins around it: an unknown context is not created by looking it up,
 * revoked and deleted are terminal and do not overwrite each other, a task
 * update never walks backwards, and the whole mapping comes back after a
 * restart of the process that wrote it.
 */

const ROUTE: A2aReturnRoute = {
  delivery: { deliver: true, channel: "telegram", accountId: "acct-1", to: "+100", threadId: 7 },
  origin: { provider: "telegram", accountId: "acct-1", to: "+100", threadId: 7 },
};

let env: A2aTestEnvironment;

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-conversations-");
});

afterEach(() => {
  env.dispose();
});

async function openBoth(): Promise<void> {
  await openA2aContext({
    grantId: "grant-a",
    role: "client",
    peerContextId: "ctx-1",
    localSessionKey: "agent:acme-researcher:main",
    localAgentId: "acme-researcher",
    returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
  });
  await openA2aContext({
    grantId: "grant-b",
    role: "server",
    peerContextId: "ctx-1",
    localSessionKey: "agent:wanda:main",
    localAgentId: "wanda",
    returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
  });
}

describe("conversation rows", () => {
  // THE ONE THAT BITES.
  it("keeps two reciprocal conversations apart when both sides choose the same ids", async () => {
    await openBoth();

    const ours = findA2aContext({ grantId: "grant-a", peerContextId: "ctx-1" });
    const theirs = findA2aContext({ grantId: "grant-b", peerContextId: "ctx-1" });
    expect(ours?.localSessionKey).toBe("agent:acme-researcher:main");
    expect(theirs?.localSessionKey).toBe("agent:wanda:main");
    expect(ours?.contextKey).not.toBe(theirs?.contextKey);
    expect(ours?.role).toBe("client");
    expect(theirs?.role).toBe("server");

    // Equal task ids on the two grants are two rows, and each stays in its own
    // conversation. A return cannot leave the grant it arrived on.
    await recordA2aTaskState({
      contextKey: a2aContextKey("grant-a", "ctx-1"),
      grantId: "grant-a",
      peerTaskId: "task-1",
      state: "working",
    });
    await recordA2aTaskState({
      contextKey: a2aContextKey("grant-b", "ctx-1"),
      grantId: "grant-b",
      peerTaskId: "task-1",
      state: "completed",
    });
    expect(findA2aTask({ grantId: "grant-a", peerTaskId: "task-1" })?.state).toBe("working");
    expect(findA2aTask({ grantId: "grant-b", peerTaskId: "task-1" })?.state).toBe("completed");
    expect(listA2aTasksForContext(a2aContextKey("grant-a", "ctx-1"))).toHaveLength(1);

    // Revoking one grant leaves the other conversation live.
    expect(await markA2aContextsRevoked("grant-a")).toBe(1);
    expect(findA2aContext({ grantId: "grant-a", peerContextId: "ctx-1" })?.state).toBe("revoked");
    expect(findA2aContext({ grantId: "grant-b", peerContextId: "ctx-1" })?.state).toBe("active");
  });

  it("does not create a conversation by looking one up", () => {
    expect(findA2aContext({ grantId: "grant-a", peerContextId: "never-seen" })).toBeNull();
    expect(getA2aContext(a2aContextKey("grant-a", "never-seen"))).toBeNull();
    expect(listA2aContextsForGrant("grant-a")).toEqual([]);
  });

  it("returns the open conversation rather than minting a second one", async () => {
    const first = await openA2aContext({
      grantId: "grant-a",
      role: "client",
      peerContextId: "ctx-1",
      localSessionKey: "agent:acme-researcher:main",
      localAgentId: "acme-researcher",
      returnRoute: ROUTE,
    });
    const again = await openA2aContext({
      grantId: "grant-a",
      role: "client",
      peerContextId: "ctx-1",
      // A later caller offering a different chat and a different destination
      // changes neither: the route was frozen when the conversation opened.
      localSessionKey: "agent:acme-researcher:subagent:other",
      localAgentId: "acme-researcher",
      returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
    });
    expect(again.contextKey).toBe(first.contextKey);
    expect(again.localSessionKey).toBe("agent:acme-researcher:main");
    expect(again.returnRoute).toEqual(ROUTE);
    expect(listA2aContextsForGrant("grant-a")).toHaveLength(1);
  });

  it("keeps a deleted conversation deleted when its grant is later revoked", async () => {
    await openBoth();
    const key = a2aContextKey("grant-a", "ctx-1");
    expect((await markA2aContextDeleted(key))?.state).toBe("deleted");
    expect(await markA2aContextsRevoked("grant-a")).toBe(0);
    expect(getA2aContext(key)?.state).toBe("deleted");
  });

  it("finds every conversation that belongs to one chat", async () => {
    await openBoth();
    expect(listA2aContextsForSession("agent:wanda:main").map((row) => row.grantId)).toEqual(["grant-b"]);
  });

  it("brings the whole mapping back after a restart", async () => {
    await openA2aContext({
      grantId: "grant-a",
      role: "client",
      peerContextId: "ctx-1",
      localSessionKey: "agent:acme-researcher:main",
      localAgentId: "acme-researcher",
      localProjectId: "project-7",
      returnRoute: ROUTE,
    });
    await recordA2aTaskState({
      contextKey: a2aContextKey("grant-a", "ctx-1"),
      grantId: "grant-a",
      peerTaskId: "task-1",
      state: "input-required",
      seq: 4,
    });

    env.restart();

    const context = findA2aContext({ grantId: "grant-a", peerContextId: "ctx-1" });
    expect(context?.localSessionKey).toBe("agent:acme-researcher:main");
    expect(context?.localProjectId).toBe("project-7");
    expect(context?.returnRoute).toEqual(ROUTE);
    const task = findA2aTask({ grantId: "grant-a", peerTaskId: "task-1" });
    expect(task?.state).toBe("input-required");
    expect(task?.lastSeq).toBe(4);
  });

  it("reads an unreadable return route as no route rather than as a default one", async () => {
    await openA2aContext({
      grantId: "grant-a",
      role: "client",
      peerContextId: "ctx-1",
      localSessionKey: "agent:acme-researcher:main",
      localAgentId: "acme-researcher",
      returnRoute: ROUTE,
    });
    const { getEasyDb } = await import("../../easy-db/database.js");
    getEasyDb()
      .prepare("UPDATE a2a_contexts SET return_route_json = '{\"delivery\":\"nonsense\"}' WHERE context_key = ?")
      .run(a2aContextKey("grant-a", "ctx-1"));
    const context = findA2aContext({ grantId: "grant-a", peerContextId: "ctx-1" });
    expect(context).not.toBeNull();
    expect(context?.returnRoute).toBeNull();
  });
});

describe("task rows", () => {
  const CONTEXT = a2aContextKey("grant-a", "ctx-1");

  beforeEach(async () => {
    await openA2aContext({
      grantId: "grant-a",
      role: "client",
      peerContextId: "ctx-1",
      localSessionKey: "agent:acme-researcher:main",
      localAgentId: "acme-researcher",
      returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
    });
  });

  it("never walks a task backwards on a replayed update", async () => {
    const base = { contextKey: CONTEXT, grantId: "grant-a", peerTaskId: "task-1" } as const;
    await recordA2aTaskState({ ...base, state: "working", seq: 2 });
    await recordA2aTaskState({ ...base, state: "submitted", seq: 1 });
    expect(getA2aTask(a2aTaskKey("grant-a", "task-1"))?.state).toBe("working");
    await recordA2aTaskState({ ...base, state: "completed", seq: 3 });
    expect(getA2aTask(a2aTaskKey("grant-a", "task-1"))?.state).toBe("completed");
  });

  it("never lets a message take a finished task back to running", async () => {
    // A message arriving on a task is evidence the task exists and no evidence
    // at all that it is working. If it were recorded as a state, a completed
    // task would go back to running and a reconnect would re-run finished work.
    const key = a2aTaskKey("grant-a", "task-1");
    await recordA2aTaskState({
      contextKey: CONTEXT,
      grantId: "grant-a",
      peerTaskId: "task-1",
      state: "completed",
      seq: 9,
    });
    await touchA2aTask({ contextKey: CONTEXT, grantId: "grant-a", peerTaskId: "task-1" });
    expect(getA2aTask(key)?.state).toBe("completed");
    expect(getA2aTask(key)?.lastSeq).toBe(9);
    // And it creates the row when there is none.
    await touchA2aTask({ contextKey: CONTEXT, grantId: "grant-a", peerTaskId: "task-2" });
    expect(getA2aTask(a2aTaskKey("grant-a", "task-2"))?.state).toBe("working");
  });

  it("does not erase a high-water mark with an update that carries no sequence", async () => {
    const key = a2aTaskKey("grant-a", "task-1");
    const base = { contextKey: CONTEXT, grantId: "grant-a", peerTaskId: "task-1" } as const;
    await recordA2aTaskState({ ...base, state: "working", seq: 7 });
    await recordA2aTaskState({ ...base, state: "input-required" });
    expect(getA2aTask(key)?.state).toBe("input-required");
    expect(getA2aTask(key)?.lastSeq).toBe(7);
    // The mark still holds, so a replay at 6 is still refused.
    await recordA2aTaskState({ ...base, state: "submitted", seq: 6 });
    expect(getA2aTask(key)?.state).toBe("input-required");
  });

  it("records a state it does not recognise as unknown rather than dropping the row", async () => {
    await recordA2aTaskState({
      contextKey: CONTEXT,
      grantId: "grant-a",
      peerTaskId: "task-1",
      // A peer on a newer protocol revision. The row still has to exist.
      state: "teleporting" as never,
    });
    expect(getA2aTask(a2aTaskKey("grant-a", "task-1"))?.state).toBe("unknown");
  });

  it("keeps a requested cancellation apart from the state the peer reports", async () => {
    const key = a2aTaskKey("grant-a", "task-1");
    await recordA2aTaskState({ contextKey: CONTEXT, grantId: "grant-a", peerTaskId: "task-1", state: "working" });
    await markA2aTaskCancelRequested({ taskKey: key, contextKey: CONTEXT, now: () => 1_000 });
    // The peer completes it anyway. Both facts survive, which is what makes a
    // refused cancellation visible instead of reading as success.
    await recordA2aTaskState({ contextKey: CONTEXT, grantId: "grant-a", peerTaskId: "task-1", state: "completed" });
    const task = getA2aTask(key);
    expect(task?.cancelRequestedAtMs).toBe(1_000);
    expect(task?.state).toBe("completed");
    // Asking twice does not move the first time of asking.
    await markA2aTaskCancelRequested({ taskKey: key, contextKey: CONTEXT, now: () => 9_000 });
    expect(getA2aTask(key)?.cancelRequestedAtMs).toBe(1_000);
  });

  it("binds a task to one local job and refuses a second", async () => {
    const key = a2aTaskKey("grant-a", "task-1");
    await recordA2aTaskState({ contextKey: CONTEXT, grantId: "grant-a", peerTaskId: "task-1", state: "working" });
    expect((await bindA2aTaskToLocalJob({ taskKey: key, localJobId: "job-1" }))?.localJobId).toBe("job-1");
    expect((await bindA2aTaskToLocalJob({ taskKey: key, localJobId: "job-2" }))?.localJobId).toBe("job-1");
  });

  /**
   * A peer reusing one task id across two of its own conversations.
   *
   * The key is `<grantId>:<peerTaskId>`, so both name one row. Under an export
   * grant the two conversations are two chats of one published agent, which
   * makes this the state of one customer's work reported into another's.
   */
  it("keeps a task in the conversation that first claimed it", async () => {
    await openBoth();
    const first = a2aContextKey("grant-a", "ctx-1");
    const second = a2aContextKey("grant-a", "ctx-2");
    await openA2aContext({
      grantId: "grant-a",
      role: "client",
      peerContextId: "ctx-2",
      localSessionKey: "agent:acme-researcher:subagent:second",
      localAgentId: "acme-researcher",
      returnRoute: ROUTE,
    });

    await recordA2aTaskState({ contextKey: first, grantId: "grant-a", peerTaskId: "task-1", state: "working", seq: 1 });
    // The same task id, from the peer's OTHER conversation.
    const intruder = await recordA2aTaskState({
      contextKey: second,
      grantId: "grant-a",
      peerTaskId: "task-1",
      state: "completed",
      seq: 2,
    });

    // Neither the conversation nor the state moved, and the caller is handed
    // the row that owns it so it can see that it was.
    expect(intruder.contextKey).toBe(first);
    expect(intruder.state).toBe("working");
    expect(listA2aTasksForContext(second)).toEqual([]);

    // And touching it says the same thing.
    const touched = await touchA2aTask({ contextKey: second, grantId: "grant-a", peerTaskId: "task-1" });
    expect(touched.contextKey).toBe(first);
  });

  it("does not let an unsequenced update reopen a finished task", async () => {
    await openBoth();
    const key = a2aContextKey("grant-a", "ctx-1");
    await recordA2aTaskState({ contextKey: key, grantId: "grant-a", peerTaskId: "task-2", state: "completed", seq: 10 });

    // No sequence, so it is ordered by nothing: a poll's answer and a replayed
    // old event look the same. Applying it would take a finished task back to
    // running and invite a reconnect to re-run the work.
    const stray = await recordA2aTaskState({
      contextKey: key,
      grantId: "grant-a",
      peerTaskId: "task-2",
      state: "working",
    });
    expect(stray.state).toBe("completed");
    expect(stray.lastSeq).toBe(10);

    // A sequenced one still advances.
    const later = await recordA2aTaskState({
      contextKey: key,
      grantId: "grant-a",
      peerTaskId: "task-2",
      state: "failed",
      seq: 11,
    });
    expect(later.state).toBe("failed");
  });

  it("still applies an unsequenced update to a task that is still live", async () => {
    await openBoth();
    const key = a2aContextKey("grant-a", "ctx-1");
    // Sequenced first, so the mark exists and only the terminality rule can
    // decide this: an unsequenced poll answer is the newest thing anyone knows
    // about a task still waiting on somebody.
    await recordA2aTaskState({ contextKey: key, grantId: "grant-a", peerTaskId: "task-3", state: "working", seq: 7 });
    const next = await recordA2aTaskState({
      contextKey: key,
      grantId: "grant-a",
      peerTaskId: "task-3",
      state: "input-required",
    });
    expect(next.state).toBe("input-required");
    expect(next.lastSeq).toBe(7);
  });

  /**
   * The outbound half of the causal bound.
   *
   * The inbound half is enforced where a message arrives. Without this one, a
   * chain restarted at hop 1 on every message this instance sends bounds
   * nothing: both instances answer for ever, each reading "plenty left", at a
   * model call per hop on both machines.
   */
  it("advances a conversation's chain and refuses at the same bound a local exchange stops at", async () => {
    await openBoth();
    const key = a2aContextKey("grant-a", "ctx-1");
    const first = await advanceA2aContextChain(key, { newChainId: () => "chain-1" });
    expect(first).toEqual({ ok: true, chain: { id: "chain-1", hop: 1 } });

    // A second send continues the same chain rather than starting one.
    const second = await advanceA2aContextChain(key, { newChainId: () => "chain-2" });
    expect(second).toEqual({ ok: true, chain: { id: "chain-1", hop: 2 } });
    expect(getA2aContext(key)?.chain).toEqual({ id: "chain-1", hop: 2 });

    // At the bound it refuses, and the row is left where it was so a human can
    // still start a fresh chain afterwards.
    await recordA2aContextChain(key, { id: "chain-1", hop: A2A_MAX_CAUSAL_HOPS });
    const over = await advanceA2aContextChain(key, { newChainId: () => "chain-3" });
    expect(over).toEqual({ ok: false, hop: A2A_MAX_CAUSAL_HOPS + 1, limit: A2A_MAX_CAUSAL_HOPS });
    expect(getA2aContext(key)?.chain).toEqual({ id: "chain-1", hop: A2A_MAX_CAUSAL_HOPS });

    // A human breaking the chain starts the next exchange from nothing.
    await resetA2aContextChain(key);
    expect(getA2aContext(key)?.chain).toBeUndefined();
    expect(await advanceA2aContextChain(key, { newChainId: () => "chain-4" })).toEqual({
      ok: true,
      chain: { id: "chain-4", hop: 1 },
    });
  });

  it("keeps the count across a restart, because a turn begun before one answers after it", async () => {
    await openBoth();
    const key = a2aContextKey("grant-a", "ctx-1");
    await advanceA2aContextChain(key, { newChainId: () => "chain-1" });
    await advanceA2aContextChain(key, { newChainId: () => "chain-1" });

    env.restart();

    expect(getA2aContext(key)?.chain).toEqual({ id: "chain-1", hop: 2 });
    expect(await advanceA2aContextChain(key, { newChainId: () => "chain-x" })).toEqual({
      ok: true,
      chain: { id: "chain-1", hop: 3 },
    });
  });

  it("never rewinds the count on a replayed inbound chain", async () => {
    await openBoth();
    const key = a2aContextKey("grant-a", "ctx-1");
    await recordA2aContextChain(key, { id: "chain-1", hop: 9 });
    // A message replayed from earlier in the exchange. Applying it would hand
    // the loop eight hops back.
    await recordA2aContextChain(key, { id: "chain-1", hop: 2 });
    expect(getA2aContext(key)?.chain).toEqual({ id: "chain-1", hop: 9 });
    // And a message with no chain at all says nothing either way.
    await recordA2aContextChain(key, undefined);
    expect(getA2aContext(key)?.chain).toEqual({ id: "chain-1", hop: 9 });
  });

  /**
   * THE ONE THAT BITES, and it broke a hosted conversation permanently.
   *
   * `recordA2aContextChain` only ever moved forward and never read `chain_id`,
   * so the hosting side's count could only climb: the two resets are both
   * driven by a LOCAL human, and the hosting side has no local human in its
   * path at all. After the bound's worth of exchanges every reply in that
   * conversation was refused `hop_limit_exceeded` for ever, about a loop that
   * had not happened, while the importer's person kept typing and kept being
   * answered into a chat whose answers no longer crossed.
   */
  it("adopts a fresh chain from the other instance's person, for ever", async () => {
    await openBoth();
    const key = a2aContextKey("grant-a", "ctx-1");

    // The bound's worth of exchanges, each one a person's message on the other
    // side (a fresh chain at hop 1) and this side's reply.
    for (let exchange = 1; exchange <= A2A_MAX_CAUSAL_HOPS; exchange += 1) {
      await recordA2aContextChain(key, { id: `chain-${exchange}`, hop: 1 });
      expect(await advanceA2aContextChain(key, { newChainId: () => "unused" })).toEqual({
        ok: true,
        chain: { id: `chain-${exchange}`, hop: 2 },
      });
    }

    // And the next one still works, which is the whole point.
    await recordA2aContextChain(key, { id: "chain-next", hop: 1 });
    expect(await advanceA2aContextChain(key, { newChainId: () => "unused" })).toEqual({
      ok: true,
      chain: { id: "chain-next", hop: 2 },
    });
  });

  it("still stops a genuine agent-to-agent loop, in both directions", async () => {
    // The control for the case above. A loop keeps ONE chain id, so the
    // adoption arm never fires, the count climbs on alternate crossings, and
    // both rows end at the bound with neither side able to send the next one.
    await openBoth();
    const host = a2aContextKey("grant-b", "ctx-1");
    const importer = a2aContextKey("grant-a", "ctx-1");
    const chainId = () => "loop";

    let outbound = await advanceA2aContextChain(importer, { newChainId: chainId });
    expect(outbound).toEqual({ ok: true, chain: { id: "loop", hop: 1 } });
    let crossings = 0;
    for (; crossings < A2A_MAX_CAUSAL_HOPS * 2; crossings += 1) {
      if (!outbound.ok) {
        break;
      }
      await recordA2aContextChain(host, outbound.chain);
      const hostReply = await advanceA2aContextChain(host, { newChainId: chainId });
      if (!hostReply.ok) {
        break;
      }
      await recordA2aContextChain(importer, hostReply.chain);
      outbound = await advanceA2aContextChain(importer, { newChainId: chainId });
    }

    expect(crossings).toBeLessThan(A2A_MAX_CAUSAL_HOPS * 2);
    expect(await advanceA2aContextChain(host, { newChainId: chainId })).toEqual({
      ok: false,
      hop: A2A_MAX_CAUSAL_HOPS + 1,
      limit: A2A_MAX_CAUSAL_HOPS,
    });
    expect(await advanceA2aContextChain(importer, { newChainId: chainId })).toEqual({
      ok: false,
      hop: A2A_MAX_CAUSAL_HOPS + 1,
      limit: A2A_MAX_CAUSAL_HOPS,
    });
  });

  it("refuses to advance a conversation that has ended", async () => {
    await openBoth();
    const key = a2aContextKey("grant-a", "ctx-1");
    await markA2aContextDeleted(key);
    expect(await advanceA2aContextChain(key, { newChainId: () => "chain-1" })).toMatchObject({ ok: false });
  });
});
