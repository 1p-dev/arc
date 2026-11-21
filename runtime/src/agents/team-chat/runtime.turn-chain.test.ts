import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { TEAM_CHAT_MAX_CAUSAL_HOPS, type TeamChatCausalChain } from "../../sessions/team-chat.js";
import {
  __testing as turnChainTesting,
  advanceTeamChatTurnChain,
  holdTeamChatTurnChain,
} from "../../sessions/team-chat-turn-chain.js";
import type { DeliverSessionInputParams } from "../session-input/types.js";
import { __testing as resolutionTesting } from "../tools/sessions-resolution.js";
import { __testing, createAgentChatRuntime } from "./runtime.js";
import { closeTeamChatThreadStore, setTeamChatDbPathForTests } from "./thread-store.js";

/**
 * Two agents both told to answer every message stop at the loop limit, however their messages reach them.
 *
 * host.example.com, 21 Nov: main ("reply hello i'm here to any agent that messages you") and a Claude Code chat answered
 * each other without end. Main was busy, so each answer was steered into the one turn the first message started,
 * and every send of that turn carried that first message's chain: `hopsRemaining: 98`, for ever. The harness's
 * side is driven as `commands/agent.ts` drives it (its turn holds the waking message's chain) and sends through the
 * runtime its session MCP's `teammate` runs; the busy agent's side is advanced as a drained steer advances it
 * (`steering.ts`).
 */

const MAIN = "agent:main:main";
const HARNESS = "agent:claude:subagent:harness-chat";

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
  agents: { list: [{ id: "main" }, { id: "claude" }] },
  tools: { sessions: { visibility: "all" } },
} as PlayerOneConfig;

const loadSessionEntry = (key: string) => ({
  cfg: {},
  storePath: "",
  store: {},
  entry: key === MAIN || key === HARNESS ? { sessionId: `s-${key}`, updatedAt: 1 } : undefined,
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
    (deliver.mock.calls.at(-1)?.[0] as { input?: { teamChat?: { record?: { chain?: TeamChatCausalChain } } } })
      ?.input?.teamChat?.record?.chain;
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
