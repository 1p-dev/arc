import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A public link's visitors have a lane of their own (the endpoint review's P2).
 *
 * THE DEFECT. A visitor's turn was queued with no lane, so it ran on `main`: six
 * wide, plain FIFO, and the lane the operator's own chat runs on. One address
 * inside the send guard could put minutes of strangers' turns in front of the
 * operator's next message, with no limit met and nothing refused.
 *
 * WHAT IS REAL HERE. The ingress, the session-input queue and the gateway's
 * delivery service over a real `1p.db`; the fact "this chat is a public
 * link's" read from the real store; the lane widths as the gateway registers
 * them (`applyGatewayLaneConcurrency`); the command queue; the turn budget; and
 * the runner's own lane and class resolution. Doubled, as in
 * `conversation/ingress-queue.test.ts` and for its reasons: `loadSessionEntry`
 * (a unit test has no session store on disk) and `steerIntoActiveRun` (it has
 * no pi run). `runOnItsLane` stands in for the turn itself and does the ONE
 * thing `runEmbeddedPiAgent` does with a run's lane (`pi-embedded-runner/run.ts`,
 * at "const globalLane = resolveGlobalLane(params.lane)"): the session lane,
 * then the global lane, then a turn slot of that lane's class.
 *
 * So the lane a visitor's turn waits in below is the one the PRODUCT named, in
 * the run parameters the gateway dispatched. Take the visitor arm out of
 * `session-input/gateway.ts` and the first case goes red: the visitors fill
 * `main` and the operator waits behind them.
 */

const doubles = vi.hoisted(() => ({
  loadSessionEntry: vi.fn(),
  steerIntoActiveRun: vi.fn((): boolean => false),
}));

vi.mock("../../gateway/session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/session-utils.js")>()),
  loadSessionEntry: doubles.loadSessionEntry,
}));

vi.mock("../../agents/steering.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/steering.js")>()),
  steerIntoActiveRun: doubles.steerIntoActiveRun,
}));

import { resolveGlobalLane, resolveSessionLane, turnClassForRun } from "../../agents/pi-embedded-runner/lanes.js";
import { createGatewaySessionInputDeliveryService } from "../../agents/session-input/gateway.js";
import { createSessionInputQueueStore } from "../../agents/session-input/store.js";
import { A2A_INCOMING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import { DEFAULT_AGENT_MAX_CONCURRENT } from "../../config/agent-limits.js";
import { applyGatewayLaneConcurrency } from "../../gateway/server-lanes.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import type { SubagentRunParams } from "../../plugins/runtime/types.js";
import { enqueueCommandInLane, resetAllLanes, setCommandLaneConcurrency } from "../../process/command-queue.js";
import { CommandLane } from "../../process/lanes.js";
import { resetTurnBudgetForTests, withTurnSlot } from "../../process/turn-budget.js";
import { buildVisitorRemoteAuthor } from "../../sessions/remote-author.js";
import { a2aHostedSessionKey } from "../conversation/admission.js";
import { a2aContextKey } from "../conversation/correlation.js";
import { receiveA2aPeerMessage } from "../conversation/ingress.js";
import { clearA2aConversationObservers } from "../conversation/native-state.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "../conversation/return-route.js";
import { openA2aContext } from "../store/contexts.js";
import { createA2aGrant } from "../store/grants.js";
import {
  A2A_PLAYER_ONE_METADATA_KEY,
  A2A_PLAYER_ONE_WIRE_VERSION,
  readPlayerOneWireEnvelope,
} from "../wire/envelope.js";
import { openTheLink, startOpenTestHarness, type OpenedLink, type OpenTestHarness } from "./open.test-helpers.js";
import { A2A_OPEN_DEFAULT_LANE_WIDTH, A2A_OPEN_GRANTEE_PEER_ID } from "./types.js";
import { mintA2aOpenVisitorId } from "./visitor-ids.js";

const OPERATOR_AGENT = "main";

let harness: OpenTestHarness;
let link: OpenedLink;
let service: ReturnType<typeof createGatewaySessionInputDeliveryService>;
/** The run parameters the gateway dispatched, in order. */
let runs: SubagentRunParams[];
/** The chats whose turn has STARTED: past the session lane, the global lane and the turn budget. */
let started: string[];
let releases: Map<string, () => void>;
let finished: Map<string, Promise<void>>;
let messages = 0;

function runOnItsLane(params: SubagentRunParams): { runId: string } {
  runs.push(params);
  const runId = `run-${runs.length}`;
  const globalLane = resolveGlobalLane(params.lane);
  const turnClass = turnClassForRun(params.lane, globalLane);
  const held = new Promise<void>((resolve) => releases.set(params.sessionKey, resolve));
  finished.set(
    runId,
    enqueueCommandInLane(resolveSessionLane(params.sessionKey), () =>
      enqueueCommandInLane(
        globalLane,
        withTurnSlot(
          turnClass ? { class: turnClass, sessionKey: params.sessionKey, lane: globalLane, runId } : null,
          async () => {
            started.push(params.sessionKey);
            await held;
          },
        ),
      ),
    ),
  );
  return { runId };
}

type HostedChat = { sessionKey: string; grantId: string; peerContextId: string };

/** A hosted conversation under `grantId`, in the chat the admission would mint. */
async function hostedChat(grantId: string): Promise<HostedChat> {
  const peerContextId = mintA2aOpenVisitorId().storedId;
  const sessionKey = a2aHostedSessionKey({
    localAgentId: harness.agentId,
    contextKey: a2aContextKey(grantId, peerContextId),
  });
  await openA2aContext({
    grantId,
    role: "server",
    peerContextId,
    localSessionKey: sessionKey,
    localAgentId: harness.agentId,
    returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
  });
  return { sessionKey, grantId, peerContextId };
}

/** A chat a PAIRED peer started: hosted, the same key shape, and not a public link's. */
async function pairedChat(): Promise<HostedChat> {
  const grant = await createA2aGrant({
    direction: A2A_INCOMING_GRANT_DIRECTION,
    granteePeerId: harness.selfPeerId,
    publicationId: harness.publicationId,
    state: "active",
  });
  return await hostedChat(grant.grantId);
}

/** A message into a hosted chat through the real ingress, as the open handler and the paired handler each send one. */
async function says(chat: HostedChat, who: "visitor" | "peer"): Promise<void> {
  const outcome = await receiveA2aPeerMessage(
    {
      grantId: chat.grantId,
      ...(who === "visitor" ? { author: buildVisitorRemoteAuthor({ peerId: A2A_OPEN_GRANTEE_PEER_ID }) } : {}),
      event: {
        kind: "message",
        peerMessageId: `m-${(messages += 1)}`,
        peerContextId: chat.peerContextId,
        text: "do you ship to Spain?",
        envelope:
          who === "visitor"
            ? { ok: false, reason: "absent" }
            : readPlayerOneWireEnvelope({
                [A2A_PLAYER_ONE_METADATA_KEY]: {
                  v: A2A_PLAYER_ONE_WIRE_VERSION,
                  author: { kind: "agent", displayName: "Rae" },
                },
              }),
      },
      publishedAgentName: "Shop assistant",
    },
    { deliverSessionInput: async (params) => await service.deliver(params) },
  );
  expect(outcome.state.status, `the ingress took the ${who}'s message`).toBe("delivered");
}

/** The operator typing in a chat of their own. */
async function operatorSays(sessionKey: string): Promise<void> {
  const delivery = await service.deliver({
    sessionKey,
    idempotencyKey: `operator-${(messages += 1)}`,
    input: { kind: "user", text: "what is on today?" },
  });
  expect(delivery.status).toBe("queued");
}

/**
 * Every run the gateway will dispatch has been dispatched, and the lanes have
 * had their say. A lane starts a task synchronously and a turn slot is granted
 * within a tick, so after this `started` is a settled fact and not a race: a
 * polled "four have started" would also pass, for an instant, on a build where
 * six were about to.
 */
async function dispatched(count: number): Promise<void> {
  await vi.waitFor(() => expect(runs).toHaveLength(count), { timeout: 5_000, interval: 10 });
  for (let tick = 0; tick < 3; tick += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function release(sessionKey: string): void {
  const open = releases.get(sessionKey);
  if (!open) {
    throw new Error(`no held turn in ${sessionKey}`);
  }
  open();
}

function laneOf(sessionKey: string): string | undefined {
  const run = runs.find((candidate) => candidate.sessionKey === sessionKey);
  if (!run) {
    throw new Error(`no run was dispatched for ${sessionKey}`);
  }
  return run.lane;
}

beforeEach(async () => {
  harness = await startOpenTestHarness({
    prefix: "a2a-open-lane-",
    extraAgents: [{ id: OPERATOR_AGENT, default: true }],
  });
  link = await openTheLink(harness);
  runs = [];
  started = [];
  releases = new Map();
  finished = new Map();
  doubles.steerIntoActiveRun.mockImplementation(() => false);
  doubles.loadSessionEntry.mockImplementation((sessionKey: string) => ({
    cfg: {
      agents: {
        list: [
          { id: harness.agentId, sandbox: { mode: "all" } },
          { id: OPERATOR_AGENT, default: true },
        ],
      },
    },
    entry: { sessionId: `session-for-${sessionKey}` },
    canonicalKey: sessionKey,
    storePath: "missing-sessions.db",
  }));
  resetAllLanes();
  resetTurnBudgetForTests();
  service = createGatewaySessionInputDeliveryService({
    store: createSessionInputQueueStore(getPlayerOneDb()),
    logger: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
    subagent: {
      waitForRun: async ({ runId }) => {
        await finished.get(runId);
        return { status: "ok" as const };
      },
    },
    runFromStoredAuthority: async (params) => runOnItsLane(params),
  });
  service.start();
});

afterEach(async () => {
  for (const open of releases.values()) {
    open();
  }
  await Promise.all(finished.values());
  await service.waitForIdle();
  service.stop();
  clearA2aConversationObservers();
  doubles.loadSessionEntry.mockReset();
  doubles.steerIntoActiveRun.mockReset();
  resetTurnBudgetForTests();
  // The widths outlive a test in this process, so put the defaults back.
  for (const lane of [CommandLane.Main, CommandLane.Open]) {
    setCommandLaneConcurrency(lane, 1);
  }
  harness.dispose();
});

describe("a public link's visitors have a lane of their own", () => {
  it("starts the operator's turn at once while the visitor lane is FULL, and runs a waiting visitor when one ends", async () => {
    // A budget far above every width, so the lanes are the only bound here on
    // any box: a derived budget depends on the CPU limit of whatever runs this.
    applyGatewayLaneConcurrency({ agents: { defaults: { maxConcurrentTurns: 64 } } });

    // More visitors than `main` is wide, which is what makes the control bite:
    // routed to `main`, they fill it and the operator is seventh in a FIFO.
    const visitors: HostedChat[] = [];
    for (let index = 0; index < DEFAULT_AGENT_MAX_CONCURRENT + 2; index += 1) {
      visitors.push(await hostedChat(link.grantId));
    }
    for (const visitor of visitors) {
      await says(visitor, "visitor");
    }
    await dispatched(visitors.length);

    // THE PROPERTY, asserted before anything else so that a red predicate below
    // can never stand in for it: the lane is full, strangers are waiting in it,
    // and the operator's own message starts without waiting for any of them.
    const operatorChat = `agent:${OPERATOR_AGENT}:main`;
    await operatorSays(operatorChat);
    await dispatched(visitors.length + 1);
    expect(started, "the operator's turn started while visitors were waiting").toContain(operatorChat);

    // And the lane really was full: exactly its width of visitors running, the
    // rest waiting, which is what "at once" above was measured against.
    const visitorChats = visitors.map((visitor) => visitor.sessionKey);
    const running = started.filter((chat) => chat !== operatorChat);
    expect(running).toHaveLength(A2A_OPEN_DEFAULT_LANE_WIDTH);
    expect(visitorChats).toEqual(expect.arrayContaining(running));
    const waiting = visitorChats.filter((chat) => !running.includes(chat));
    expect(waiting).toHaveLength(visitors.length - A2A_OPEN_DEFAULT_LANE_WIDTH);

    // A visitor beyond the width WAITED, and runs when one of the four ends.
    release(running[0]);
    await vi.waitFor(() => expect(started).toHaveLength(A2A_OPEN_DEFAULT_LANE_WIDTH + 2), { timeout: 5_000 });
    expect(waiting).toContain(started.at(-1));
  });

  it.each([
    // Under "lanes" a budget of four keeps two slots for interactive turns, so
    // two visitors start. Under the one limit two more are the operator's own
    // (TURN_LIMIT_RESERVED_OPERATOR) and one interactive is kept, so one does.
    ["lanes" as const, 2],
    ["global" as const, 1],
  ])(
    "keeps the reserved turn slots the operator's under %s: a visitor's turn is background work",
    async (turnLimitMode, visitorsStarted) => {
      // Were a visitor interactive, four of them would hold all four and the
      // operator would wait; were the lane exempt from the budget, all four would start.
      applyGatewayLaneConcurrency({ agents: { defaults: { maxConcurrentTurns: 4, turnLimitMode } } });

      const visitors: HostedChat[] = [];
      for (let index = 0; index < A2A_OPEN_DEFAULT_LANE_WIDTH; index += 1) {
        visitors.push(await hostedChat(link.grantId));
      }
      for (const visitor of visitors) {
        await says(visitor, "visitor");
      }
      await dispatched(visitors.length);
      const operatorChat = `agent:${OPERATOR_AGENT}:main`;
      await operatorSays(operatorChat);
      await dispatched(visitors.length + 1);

      // The property first, then the count that says why it held.
      expect(started, "the operator's turn got a slot").toContain(operatorChat);
      expect(started.filter((chat) => chat !== operatorChat)).toHaveLength(visitorsStarted);
    },
  );

  it("names the lane for a visitor's chat only: a paired peer's conversation and a local chat keep the lane they had", async () => {
    applyGatewayLaneConcurrency({ agents: { defaults: { maxConcurrentTurns: 64 } } });
    const visitor = await hostedChat(link.grantId);
    const paired = await pairedChat();
    const local = `agent:${harness.agentId}:main`;

    await says(visitor, "visitor");
    await says(paired, "peer");
    await operatorSays(local);
    await dispatched(3);

    expect(laneOf(visitor.sessionKey)).toBe(CommandLane.Open);
    // THE CONTROLS. No `lane` at all, which is what these two were dispatched
    // with before the visitor lane existed, and which the runner reads as `main`.
    for (const chat of [paired.sessionKey, local]) {
      const run = runs.find((candidate) => candidate.sessionKey === chat);
      expect(run, chat).toBeDefined();
      expect(Object.hasOwn(run!, "lane"), `${chat} was given a lane`).toBe(false);
      expect(resolveGlobalLane(run!.lane)).toBe(CommandLane.Main);
    }
  });

  it("registers the visitor lane at its constant width, at boot and again on a config reload", async () => {
    // An unregistered lane is ONE wide, so a lazy pin would pass on a build that
    // never registered anything: this counts what actually starts.
    const startedIn = async (config: Parameters<typeof applyGatewayLaneConcurrency>[0]): Promise<number> => {
      resetAllLanes();
      applyGatewayLaneConcurrency(config);
      let count = 0;
      let openGate!: () => void;
      const gate = new Promise<void>((resolve) => {
        openGate = resolve;
      });
      const tasks = Array.from({ length: 12 }, () =>
        enqueueCommandInLane(CommandLane.Open, async () => {
          count += 1;
          await gate;
        }),
      );
      // A lane starts what it has room for synchronously, so this is the width.
      const counted = count;
      openGate();
      await Promise.all(tasks);
      return counted;
    };

    expect(await startedIn({})).toBe(A2A_OPEN_DEFAULT_LANE_WIDTH);
    // A reload registers it again, whatever else the new config changed.
    setCommandLaneConcurrency(CommandLane.Open, 1);
    expect(await startedIn({ agents: { defaults: { maxConcurrent: 2 } } })).toBe(A2A_OPEN_DEFAULT_LANE_WIDTH);
    // THE WIDTH IS THE CONSTANT. The config schema has no `a2a` key, so no valid
    // config carries a number for this, and one that did would change nothing.
    expect(await startedIn({ a2a: { open: { laneWidth: 7 } } } as never)).toBe(A2A_OPEN_DEFAULT_LANE_WIDTH);
  });
});
