import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  __testing as turnChainTesting,
  advanceTeamChatTurnChain,
  harnessReportChain,
  holdTeamChatTurnChain,
  recordTeamChatPairSend,
} from "../../sessions/team-chat-turn-chain.js";
import { TEAM_CHAT_MAX_CAUSAL_HOPS, type TeamChatCausalChain } from "../../sessions/team-chat.js";
import type { DeliverSessionInputParams } from "../session-input/types.js";
import { __testing as resolutionTesting } from "../tools/sessions-resolution.js";
import { __testing, createAgentChatRuntime } from "./runtime.js";
import { closeTeamChatThreadStore, setTeamChatDbPathForTests } from "./thread-store.js";

/**
 * Two agents both told to answer every message stop at the loop limit, however their messages reach them.
 *
 * instance.example.com, 21 Nov: main ("reply hello i'm here to any agent that messages you") and a Claude Code chat answered
 * each other without end. Main was busy, so each answer was steered into the one turn the first message started,
 * and every send of that turn carried that first message's chain: `hopsRemaining: 98`, for ever. The harness's
 * side is driven as `commands/agent.ts` drives it (its turn holds the waking message's chain) and sends through the
 * runtime its session MCP's `teammate` runs; the busy agent's side is advanced as a drained steer advances it
 * (`steering.ts`).
 */

const MAIN = "agent:main:main";
const HARNESS = "agent:claude:subagent:harness-chat";
/** A harness that started another harness: its turns hold their waking message's chain, as `commands/agent.ts` does. */
const STARTER_HARNESS = "agent:codex:subagent:starter-harness";

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-chat-turn-chain-"));
  setTeamChatDbPathForTests(path.join(tempDir, "team-chat.db"));
  __testing.setAgentProjectScopeResolver(({ cfg, requesterAgentId }) => ({
    projectId: "test-project",
    agentIds: new Set([requesterAgentId, ...(cfg.agents?.list ?? []).map((entry) => entry.id)]),
  }));
});

afterEach(() => {
  closeTeamChatThreadStore();
  setTeamChatDbPathForTests(null);
  __testing.setAgentProjectScopeResolver();
  resolutionTesting.setDepsForTest();
  turnChainTesting.reset();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const config = {
  agents: { list: [{ id: "main" }, { id: "claude" }, { id: "codex" }] },
  tools: { sessions: { visibility: "all" } },
} as PlayerOneConfig;

const loadSessionEntry = (key: string) => ({
  cfg: {},
  storePath: "",
  store: {},
  entry: [MAIN, HARNESS, STARTER_HARNESS].includes(key) ? { sessionId: `s-${key}`, updatedAt: 1 } : undefined,
  canonicalKey: key,
});

function sender(sessionKey: string, startChain?: TeamChatCausalChain) {
  const deliver = vi.fn(async (_params: DeliverSessionInputParams) => ({
    deliveryId: `delivery-${deliver.mock.calls.length}`,
    status: "queued" as const,
  }));
  const run = createAgentChatRuntime(
    {
      agentSessionKey: sessionKey,
      config,
      callGateway: vi.fn(async () => {
        throw new Error("no gateway in this test");
      }) as never,
      loadSessionEntry: loadSessionEntry as never,
      ...(startChain ? { teamChatChain: startChain } : {}),
    },
    {
      deliverSessionInput: deliver,
      arcTeams: { read: () => undefined, write: vi.fn(async () => true), findLead: vi.fn(() => null) },
    },
  );
  const lastChain = () =>
    (deliver.mock.calls.at(-1)?.[0] as { input?: { teamChat?: { record?: { chain?: TeamChatCausalChain } } } })?.input
      ?.teamChat?.record?.chain;
  return { run, deliver, lastChain };
}

type Answer = { details?: { status?: string; code?: string } };

describe("an embedded agent and a harness that always answer each other", () => {
  it("stop at the loop limit, the busy agent's steered messages counted", async () => {
    // The harness opens from its operator's turn: no chain.
    const harness = sender(HARNESS);
    let release = holdTeamChatTurnChain(HARNESS, undefined);
    const opened = (await harness.run({ action: "send", sessionKey: MAIN, message: "Hi main." })) as Answer;
    release();
    expect(opened.details?.status).toBe("accepted");
    const first = harness.lastChain();
    expect(first?.hop).toBe(1);

    // Main's turn starts on that message and stays busy: every later message is steered into it.
    const main = sender(MAIN, first);
    let sends = 1;
    let refused: Answer | undefined;
    for (let round = 0; round < TEAM_CHAT_MAX_CAUSAL_HOPS && !refused; round++) {
      const fromMain = (await main.run({ action: "send", sessionKey: HARNESS, message: "hello i'm here" })) as Answer;
      if (fromMain.details?.status !== "accepted") {
        refused = fromMain;
        break;
      }
      sends++;
      // Main's message wakes a harness turn, which answers with its own `teammate` send.
      release = holdTeamChatTurnChain(HARNESS, main.lastChain());
      const fromHarness = (await harness.run({ action: "send", sessionKey: MAIN, message: "Hello back!" })) as Answer;
      release();
      if (fromHarness.details?.status !== "accepted") {
        refused = fromHarness;
        break;
      }
      sends++;
      // Steered into main's busy turn, and read.
      advanceTeamChatTurnChain(MAIN, harness.lastChain());
    }

    expect(refused?.details).toMatchObject({ status: "error", code: "team_chat_causal_hop_limit" });
    expect(sends).toBe(TEAM_CHAT_MAX_CAUSAL_HOPS);
  });

  it("a harness send in a turn no message started starts a chain of its own", async () => {
    const harness = sender(HARNESS);
    const release = holdTeamChatTurnChain(HARNESS, { id: "old", hop: 60 });
    release();

    await harness.run({ action: "send", sessionKey: MAIN, message: "New topic." });

    expect(harness.lastChain()).toMatchObject({ hop: 1 });
    expect(harness.lastChain()?.id).not.toBe("old");
  });
});

/**
 * Security review of lane N, finding 1: a harness's `manager_respond` report carries its turn's origin, so its starter
 * may answer it, and the two could answer each other with nobody there. The report carries its turn's chain one hop on
 * (`harnessReportChain`, as `manager_respond` uses it), the starter's turn counts its sends on it
 * (`InputProvenance.chain`: an embedded agent's own chain, a harness's held one), and the loop limit stops them.
 */
describe("a starter and the harness it started, answering each other through reports", () => {
  async function cycle(starterKey: string, starterIsHarness: boolean) {
    const starterSends = (reportChain?: TeamChatCausalChain) => {
      if (!starterIsHarness) {
        // An embedded agent's turn takes the report's chain as its own (`attempt.ts`).
        return sender(starterKey, reportChain);
      }
      // A harness's turn holds it while the turn runs (`commands/agent.ts`).
      holdTeamChatTurnChain(starterKey, reportChain);
      return sender(starterKey);
    };
    // The starter starts the harness from the operator's turn: no chain.
    let starter = starterSends();
    let messages = 0;
    let stoppedBy: "report" | "send" | undefined;
    for (let round = 0; round <= TEAM_CHAT_MAX_CAUSAL_HOPS && !stoppedBy; round++) {
      const sent = (await starter.run({ action: "send", sessionKey: HARNESS, message: "Carry on." })) as Answer;
      if (sent.details?.status !== "accepted") {
        expect(sent.details).toMatchObject({ status: "error", code: "team_chat_causal_hop_limit" });
        stoppedBy = "send";
        break;
      }
      messages++;
      // The starter's message wakes a harness turn, which reports to its starter.
      const release = holdTeamChatTurnChain(HARNESS, starter.lastChain());
      const report = harnessReportChain(HARNESS, starterKey);
      release();
      if (!report) {
        stoppedBy = "report";
        break;
      }
      recordTeamChatPairSend(HARNESS, starterKey);
      messages++;
      starter = starterSends(report);
    }
    return { messages, stoppedBy };
  }

  it("stop at the loop limit for main and its harness", async () => {
    const { messages, stoppedBy } = await cycle(MAIN, false);
    expect(stoppedBy).toBeDefined();
    expect(messages).toBe(TEAM_CHAT_MAX_CAUSAL_HOPS);
  });

  it("stop at the loop limit for a harness and the harness it started", async () => {
    const { messages, stoppedBy } = await cycle(STARTER_HARNESS, true);
    expect(stoppedBy).toBeDefined();
    expect(messages).toBe(TEAM_CHAT_MAX_CAUSAL_HOPS);
  });

  it("a report from a turn no message started starts a chain at hop 1", () => {
    expect(harnessReportChain(HARNESS, MAIN)).toMatchObject({ hop: 1 });
  });
});

describe("real-counting local pair and start loop limits", () => {
  type RichAnswer = {
    details?: { status?: string; code?: string; hopsRemaining?: number; sessionKey?: string; error?: string };
  };

  function makeSession(
    sessionKey: string,
    knownSessions: Set<string>,
    opts?: {
      startChain?: TeamChatCausalChain;
      deliverFails?: boolean;
      deliverStatus?: "queued" | "duplicate" | "processed";
      cfg?: PlayerOneConfig;
    },
  ) {
    const deliver = vi.fn(async (_params: DeliverSessionInputParams) => {
      if (opts?.deliverFails) {
        throw new Error("queue unavailable");
      }
      return {
        deliveryId: `delivery-${deliver.mock.calls.length}`,
        status: opts?.deliverStatus ?? ("queued" as const),
      };
    });
    const gateway = vi.fn(async (request: { method: string; params?: { key?: string } }) => {
      if (request.method === "sessions.create" && typeof request.params?.key === "string") {
        knownSessions.add(request.params.key);
        return { ok: true };
      }
      if (request.method === "sessions.patch" || request.method === "sessions.delete") {
        if (request.method === "sessions.delete" && typeof request.params?.key === "string") {
          knownSessions.delete(request.params.key);
        }
        return { ok: true };
      }
      throw new Error(`unexpected gateway method ${request.method}`);
    });
    const run = createAgentChatRuntime(
      {
        agentSessionKey: sessionKey,
        config: opts?.cfg ?? config,
        callGateway: gateway as never,
        loadSessionEntry: ((key: string) => ({
          cfg: {},
          storePath: "",
          store: {},
          entry: knownSessions.has(key) ? { sessionId: `s-${key}`, updatedAt: 1 } : undefined,
          canonicalKey: key,
        })) as never,
        ...(opts?.startChain ? { teamChatChain: opts.startChain } : {}),
      },
      {
        deliverSessionInput: deliver,
        inheritSessionProjectId: () => "test-project",
        arcTeams: { read: () => undefined, write: vi.fn(async () => true), findLead: vi.fn(() => null) },
      },
    );
    const lastChain = () =>
      (deliver.mock.calls.at(-1)?.[0] as { input?: { teamChat?: { record?: { chain?: TeamChatCausalChain } } } })?.input
        ?.teamChat?.record?.chain;
    return { run, deliver, lastChain };
  }

  it("stops a ring of three by 1,500 sends", async () => {
    let clock = 1_000_000;
    turnChainTesting.setNowForTests(() => clock);
    const A = MAIN;
    const B = HARNESS;
    const C = STARTER_HARNESS;
    const known = new Set([A, B, C]);
    const sessions = new Map([
      [A, makeSession(A, known)],
      [B, makeSession(B, known)],
      [C, makeSession(C, known)],
    ]);
    const ring: Array<[string, string]> = [
      [A, B],
      [B, C],
      [C, A],
    ];
    let sends = 0;
    let refused: RichAnswer | undefined;
    for (let i = 0; i <= TEAM_CHAT_MAX_CAUSAL_HOPS * 3 + 5; i++) {
      const edge = ring[i % 3];
      if (!edge) {
        throw new Error("missing ring edge");
      }
      const [from, to] = edge;
      const senderSession = sessions.get(from);
      if (!senderSession) {
        throw new Error(`missing session ${from}`);
      }
      const answer = (await senderSession.run({
        action: "send",
        sessionKey: to,
        message: `hop-${i}`,
      })) as RichAnswer;
      if (answer.details?.status !== "accepted") {
        refused = answer;
        break;
      }
      sends++;
      clock += 1_000;
    }

    expect(refused?.details).toMatchObject({
      status: "error",
      code: "team_chat_causal_hop_limit",
      hopsRemaining: 0,
    });
    expect(sends).toBe(TEAM_CHAT_MAX_CAUSAL_HOPS * 3);
  });

  it("lets one lead work with 30 workers all day without a refusal and keeps hopsRemaining accurate", async () => {
    let clock = 10_000_000;
    turnChainTesting.setNowForTests(() => clock);
    const known = new Set([MAIN]);
    const workers: Array<{ key: string }> = [];

    // Start 30 workers on one chain; all succeed with accurate remaining start budget.
    let chain: TeamChatCausalChain | undefined;
    for (let i = 1; i <= 30; i++) {
      const leadTurn = makeSession(MAIN, known, { startChain: chain });
      const started = (await leadTurn.run({
        action: "start",
        agentId: "claude",
        message: `Task for worker ${i}`,
      })) as RichAnswer;
      expect(started.details?.status).toBe("accepted");
      expect(started.details?.hopsRemaining).toBe(TEAM_CHAT_MAX_CAUSAL_HOPS - i);
      const workerKey = started.details?.sessionKey ?? "";
      expect(workerKey).toBeTruthy();
      chain = leadTurn.lastChain();
      workers.push({ key: workerKey });
      clock += 5_000;
    }

    // 40 round-trips per worker (2,400 sends) spread across 24 hours with a single unbroken causal chain.
    let totalSends = 30;
    let lowestRemaining = TEAM_CHAT_MAX_CAUSAL_HOPS;
    for (let round = 0; round < 40; round++) {
      for (const worker of workers) {
        const wTurn = makeSession(worker.key, known, { startChain: chain });
        const reply = (await wTurn.run({
          action: "send",
          sessionKey: MAIN,
          message: `Report round ${round}`,
        })) as RichAnswer;
        expect(reply.details?.status).toBe("accepted");
        lowestRemaining = Math.min(lowestRemaining, reply.details?.hopsRemaining ?? 0);
        chain = wTurn.lastChain();
        totalSends++;

        const lTurn = makeSession(MAIN, known, { startChain: chain });
        const nextTask = (await lTurn.run({
          action: "send",
          sessionKey: worker.key,
          message: `Next task ${round}`,
        })) as RichAnswer;
        expect(nextTask.details?.status).toBe("accepted");
        lowestRemaining = Math.min(lowestRemaining, nextTask.details?.hopsRemaining ?? 0);
        chain = lTurn.lastChain();
        totalSends++;
      }
      // Step 20 minutes per round (< 30 min, so counts stay live within pairs too, simulating sustained pace).
      clock += 20 * 60_000;
    }

    expect(totalSends).toBe(2_430);
    // The carried chain.hop passed 500 long ago, yet every local pair stayed well below 500.
    expect(chain?.hop).toBeGreaterThan(TEAM_CHAT_MAX_CAUSAL_HOPS);
    expect(lowestRemaining).toBe(TEAM_CHAT_MAX_CAUSAL_HOPS - 81);
  });

  it("stops ever-new starts from one lead at 500 starts, and stops A starts B starts C at 500 starts", async () => {
    let clock = 20_000_000;
    turnChainTesting.setNowForTests(() => clock);
    const known = new Set([MAIN]);
    const lead = makeSession(MAIN, known);

    // 1. One lead starting fresh workers repeatedly, with each worker answering back.
    let leadStarts = 0;
    let leadRefused: RichAnswer | undefined;
    for (let i = 0; i <= TEAM_CHAT_MAX_CAUSAL_HOPS + 2; i++) {
      const started = (await lead.run({
        action: "start",
        agentId: "claude",
        message: `Fresh worker ${i}`,
      })) as RichAnswer;
      if (started.details?.status !== "accepted") {
        leadRefused = started;
        break;
      }
      leadStarts++;
      const childKey = started.details?.sessionKey ?? "";
      expect(childKey).toBeTruthy();
      const child = makeSession(childKey, known);
      const reply = (await child.run({ action: "send", sessionKey: MAIN, message: "Done" })) as RichAnswer;
      expect(reply.details?.status).toBe("accepted");
      clock += 1_000;
    }
    expect(leadStarts).toBe(TEAM_CHAT_MAX_CAUSAL_HOPS);
    expect(leadRefused?.details).toMatchObject({
      status: "error",
      code: "team_chat_causal_hop_limit",
      hopsRemaining: 0,
      error: expect.stringMatching(/30 minutes.*existing sessions/),
    });

    // 2. Recursive spawn chain: A starts B, B starts C, ...
    turnChainTesting.reset();
    clock = 30_000_000;
    turnChainTesting.setNowForTests(() => clock);
    const chainKnown = new Set([MAIN]);
    let currentStarter = MAIN;
    let chainStarts = 0;
    let chainRefused: RichAnswer | undefined;
    for (let i = 0; i <= TEAM_CHAT_MAX_CAUSAL_HOPS + 2; i++) {
      const starterSession = makeSession(currentStarter, chainKnown);
      const started = (await starterSession.run({
        action: "start",
        agentId: "claude",
        message: `Descendant ${i}`,
      })) as RichAnswer;
      if (started.details?.status !== "accepted") {
        chainRefused = started;
        break;
      }
      chainStarts++;
      currentStarter = started.details?.sessionKey ?? "";
      expect(currentStarter).toBeTruthy();
      clock += 1_000;
    }
    expect(chainStarts).toBe(TEAM_CHAT_MAX_CAUSAL_HOPS);
    expect(chainRefused?.details).toMatchObject({
      status: "error",
      code: "team_chat_causal_hop_limit",
      hopsRemaining: 0,
    });
  });

  it("keeps a pair count across 29 quiet minutes, resets at 31, and skips refused or failed sends", async () => {
    let clock = 40_000_000;
    turnChainTesting.setNowForTests(() => clock);
    const known = new Set([MAIN, HARNESS]);
    const main = makeSession(MAIN, known);
    const harness = makeSession(HARNESS, known);

    // A failed delivery or failed start must not count toward either limit.
    const failingMain = makeSession(MAIN, known, { deliverFails: true });
    const failedSend = (await failingMain.run({
      action: "send",
      sessionKey: HARNESS,
      message: "fails",
    })) as RichAnswer;
    expect(failedSend.details).toMatchObject({ status: "error", error: "queue unavailable" });
    expect(turnChainTesting.pairCount(MAIN, HARNESS)).toBe(0);

    const failedStart = (await failingMain.run({
      action: "start",
      agentId: "claude",
      message: "fails on start",
    })) as RichAnswer;
    expect(failedStart.details).toMatchObject({ status: "error", error: "queue unavailable" });
    expect(turnChainTesting.startCount(MAIN)).toBe(0);

    for (let i = 0; i < TEAM_CHAT_MAX_CAUSAL_HOPS; i++) {
      const res = (await (i % 2 === 0 ? main : harness).run({
        action: "send",
        sessionKey: i % 2 === 0 ? HARNESS : MAIN,
        message: `msg-${i}`,
      })) as RichAnswer;
      expect(res.details?.status).toBe("accepted");
    }

    // Refused send at 20 minutes must not extend the 30-minute quiet pause.
    clock += 20 * 60_000;
    const refused20 = (await main.run({ action: "send", sessionKey: HARNESS, message: "too soon 20" })) as RichAnswer;
    expect(refused20.details).toMatchObject({ status: "error", code: "team_chat_causal_hop_limit", hopsRemaining: 0 });

    // Still refused at 29 minutes after the last accepted send.
    clock += 9 * 60_000;
    const refused29 = (await main.run({ action: "send", sessionKey: HARNESS, message: "too soon 29" })) as RichAnswer;
    expect(refused29.details).toMatchObject({ status: "error", code: "team_chat_causal_hop_limit", hopsRemaining: 0 });

    // Accepted at 31 quiet minutes after the last accepted send (only 2 minutes after the refused attempt), starting at 1.
    clock += 2 * 60_000;
    const resumed = (await main.run({ action: "send", sessionKey: HARNESS, message: "after 31m" })) as RichAnswer;
    expect(resumed.details).toMatchObject({
      status: "accepted",
      hopsRemaining: TEAM_CHAT_MAX_CAUSAL_HOPS - 1,
    });
  });

  it("does not increment or refresh the 30-minute window on duplicate or processed deliveries", async () => {
    let clock = 50_000_000;
    turnChainTesting.setNowForTests(() => clock);
    const known = new Set([MAIN, HARNESS]);
    const main = makeSession(MAIN, known);
    const dupMain = makeSession(MAIN, known, { deliverStatus: "duplicate" });
    const procMain = makeSession(MAIN, known, { deliverStatus: "processed" });

    const first = (await main.run({ action: "send", sessionKey: HARNESS, message: "real send" })) as RichAnswer;
    expect(first.details).toMatchObject({ status: "accepted", hopsRemaining: TEAM_CHAT_MAX_CAUSAL_HOPS - 1 });
    expect(turnChainTesting.pairCount(MAIN, HARNESS)).toBe(1);

    // Duplicate and already-processed retries 20 minutes later do not increment or refresh the timestamp.
    clock += 20 * 60_000;
    const dup = (await dupMain.run({ action: "send", sessionKey: HARNESS, message: "retry dup" })) as RichAnswer;
    expect(dup.details).toMatchObject({ status: "accepted", hopsRemaining: TEAM_CHAT_MAX_CAUSAL_HOPS - 1 });
    const proc = (await procMain.run({ action: "send", sessionKey: HARNESS, message: "retry proc" })) as RichAnswer;
    expect(proc.details).toMatchObject({ status: "accepted", hopsRemaining: TEAM_CHAT_MAX_CAUSAL_HOPS - 1 });
    expect(turnChainTesting.pairCount(MAIN, HARNESS)).toBe(1);

    // 31 minutes after the original accepted send (only 11 minutes after the retries), the pair starts again at 1.
    clock += 11 * 60_000;
    const next = (await main.run({ action: "send", sessionKey: HARNESS, message: "after quiet" })) as RichAnswer;
    expect(next.details).toMatchObject({ status: "accepted", hopsRemaining: TEAM_CHAT_MAX_CAUSAL_HOPS - 1 });
    expect(turnChainTesting.pairCount(MAIN, HARNESS)).toBe(1);
  });

  it("runs access checks before the pair-limit check on threadId sends", async () => {
    const known = new Set([MAIN, HARNESS]);
    const main = makeSession(MAIN, known);
    const opened = (await main.run({ action: "send", sessionKey: HARNESS, message: "open" })) as {
      details?: { thread?: { threadId?: string } };
    };
    const threadId = opened.details?.thread?.threadId ?? "";
    expect(threadId).toBeTruthy();
    for (let i = 1; i < TEAM_CHAT_MAX_CAUSAL_HOPS; i++) {
      recordTeamChatPairSend(MAIN, HARNESS);
    }

    // A caller whose target access was revoked must get forbidden on threadId before learning pair-limit state.
    const revokedCfg = {
      ...config,
      tools: {
        sessions: { visibility: "all" },
        agentToAgent: { enabled: true, allow: ["main"] },
      },
    } as PlayerOneConfig;
    const revoked = makeSession(MAIN, known, { cfg: revokedCfg });
    const denied = (await revoked.run({ action: "send", threadId, message: "probe" })) as RichAnswer;
    expect(denied.details).toMatchObject({ status: "forbidden" });
    expect(denied.details?.code).not.toBe("team_chat_causal_hop_limit");
  });
});
