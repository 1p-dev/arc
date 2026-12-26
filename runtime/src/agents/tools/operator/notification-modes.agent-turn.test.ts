/**
 * Who confirms a notification mode change, by who started the turn: a turn another agent's message started takes the
 * agent's own confirm, and the operator's own words work in one call wherever they reach the turn. Each turn is read by
 * the real `readTurnOrigin`, held as its runner holds it, and joined through the real steer.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  steerTurn: vi.fn(async () => "injected"),
  lastTurnOrigin: undefined as "operator" | undefined,
}));

vi.mock("../../policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../policy/local-resource-principal.js")>()),
  isAgentJailed: () => false,
}));
vi.mock("../../../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: () => null,
}));
vi.mock("../../../sessions/session-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../sessions/session-origin.js")>()),
  readSessionOrigin: () => undefined,
  readSessionScheduledJobs: () => ({}),
  readSessionAgentCreated: () => false,
  readSessionLastTurnOrigin: () => hoisted.lastTurnOrigin,
  readSessionLastTurnRecorded: () => hoisted.lastTurnOrigin !== undefined,
  readSessionLastTurnScheduledJobs: () => ({}),
}));
vi.mock("../../../jobs/store/job-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../jobs/store/job-origin.js")>()),
  readJobOriginForSession: () => undefined,
  readJobScheduledJobsForSession: () => ({}),
}));
vi.mock("../../../sessions/turn-start-transcript.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../sessions/turn-start-transcript.js")>()),
  readSessionTurnStartCheck: () => ({ status: "matched" }),
}));
vi.mock("../../../acp/control-plane/manager.js", () => ({
  getAcpSessionManager: () => ({
    resolveSession: ({ sessionKey }: { sessionKey: string }) => ({
      kind: "ready",
      sessionKey,
      meta: { agent: "claude" },
    }),
    hasRunningTurn: () => true,
    hasLiveTurn: () => true,
    isSettingUpTurn: () => false,
    runningTurnOffersSteering: () => true,
    steerTurn: hoisted.steerTurn,
  }),
}));
vi.mock("../../../acp/runtime/session-meta.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../acp/runtime/session-meta.js")>()),
  readAcpSessionEntry: () => undefined,
}));
vi.mock("../../harness-permissions/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../harness-permissions/index.js")>()),
  harnessTurnOutsideRefusal: () => undefined,
  scheduledHarnessTurnRefusal: async () => undefined,
  harnessAgentUseRefusal: async () => undefined,
}));
vi.mock("../../prompt/operator-section.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../prompt/operator-section.js")>()),
  operatorTimeZoneForTurn: () => "UTC",
}));

import {
  holdHarnessTurnOrigin,
  resetHarnessTurnOriginsForTests,
} from "../../../acp/control-plane/harness-turn-origin.js";
import { steerIntoHarnessTurn } from "../../../acp/harness-steer.js";
import {
  isOperatorAnswerBlockedForRun,
  recordOperatorAnswerRunStart,
  resetOperatorAnswerRunGateForTests,
} from "../../../channels/operator/operator-answer-run-gate.js";
import {
  askOperator,
  listOperatorRequests,
  respondToOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
} from "../../../channels/operator/registry.js";
import { installOperatorChatBridge, operatorRequestTurnInput } from "../../../channels/operator/request-entries.js";
import { writeOperatorChannelConfig } from "../../../channels/operator/store.js";
import type { PlayerOneConfig } from "../../../config/config.js";
import { ensureOperatorCard } from "../../../flowdown/runtime/operator-card.js";
import {
  clearNotificationChannelsForTests,
  createContactMode,
  getActiveContactMode,
  registerNotificationChannel,
  switchContactMode,
} from "../../../notifications/index.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../../player-one-db/orchestration-store.js";
import {
  type InputProvenance,
  runtimeNoticeInputProvenance,
  SUBAGENTS_COMMAND_SOURCE_TOOL,
} from "../../../sessions/input-provenance.js";
import { clearConfirmTokensForTest } from "../../confirm/tokens.js";
import { clearActiveEmbeddedRun, setActiveEmbeddedRun } from "../../pi-embedded-runner/runs.js";
import { toInputSystemEntry } from "../../session-input/types.js";
import { notifyMidTurnSteerDrained } from "../../steering-pending.js";
import { steerIntoActiveRun, steerSystemEntryIntoActiveRun } from "../../steering.js";
import {
  holdRunTurnOrigin,
  readTurnOrigin,
  resetRunTurnOriginsForTest,
  type TurnOriginRun,
} from "../../turn-origin.js";
import { createOperatorAskTool } from "./ask.js";
import { createNotificationModesTool } from "./notification-modes.js";

const CHAT = "agent:main:main";
const HELPER = "agent:main:subagent:helper";
const HARNESS = "agent:claude:acp:11111111-1111-4111-8111-111111111111";
const RUN = "run-1";

const TYPED: TurnOriginRun = {
  inputProvenance: { kind: "external_user", sourceChannel: "webchat" },
  senderIsOwner: true,
  ownerAuthoritySource: "connection",
};
const TEAMMATE: InputProvenance = {
  kind: "inter_session",
  sourceSessionKey: "agent:ops:main",
  sourceTool: "teammate",
  origin: "operator",
};
const HARNESS_REPORT: InputProvenance = {
  kind: "remote_peer",
  sourceChannel: "mcp",
  remoteAuthor: { kind: "agent", displayName: "Claude Code", peerId: "mcp:agent:claude:acp:0123" },
  origin: "operator",
};

type QueueHandle = Parameters<typeof setActiveEmbeddedRun>[1];

/**
 * Starts a turn of one of Arc's own agents, as `runEmbeddedPiAgent` does when the run becomes the session's latest.
 * `sessionId` equal to the run id is a chat whose turns share its session id as their run id.
 */
function startTurn(run: TurnOriginRun, sessionKey = CHAT, sessionId = "sess-1"): () => void {
  const facts = { trigger: "user", ...run };
  const release = holdRunTurnOrigin(RUN, readTurnOrigin({ sessionKey, ...facts }), sessionKey);
  recordOperatorAnswerRunStart(RUN, { sessionId, ...facts });
  return release;
}

/** Steers into the running turn of `RUN` through the real steer, which the turn then reads. False when it is refused. */
function joinRunningTurn(steer: (sessionId: string) => boolean): boolean {
  const pushed: object[] = [];
  const push = (msg: unknown) => {
    const ref = { msg };
    pushed.push(ref);
    return ref;
  };
  const handle: QueueHandle = {
    runId: RUN,
    queueMessage: async () => {},
    steerCustom: push,
    steerMessage: push,
    isStreaming: () => true,
    isCompacting: () => false,
    abort: () => {},
  };
  setActiveEmbeddedRun("sess-1", handle, CHAT, "main");
  try {
    const joined = steer("sess-1");
    if (joined) {
      notifyMidTurnSteerDrained(pushed.at(-1));
    }
    return joined;
  } finally {
    clearActiveEmbeddedRun("sess-1", handle, CHAT);
  }
}

const operatorSays = (sessionId: string) =>
  steerIntoActiveRun(sessionId, "I'm going to sleep", {
    source: "user",
    inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
  });

/** How an answer reaches the registry: over the operator's own connection, or from anybody else's. */
const AS_OPERATOR = { via: "in-app", answeredAsOperator: true as const };
const AS_ANOTHER = { via: "mcp", answerOrigin: "api" as const };
type Answered = typeof AS_OPERATOR | typeof AS_ANOTHER;

/** `operator_ask` in the running turn, answered while the call still waits. */
async function askAndAnswer(answered: Answered, sessionKey = CHAT): Promise<void> {
  const tool = createOperatorAskTool("main", sessionKey, undefined, undefined, RUN);
  const asked = tool.execute("ask", { question: "Switch you to Sleep?", options: ["Yes", "No"] });
  const requestId = await vi.waitFor(() => {
    const id = listOperatorRequests({ status: "pending" })[0]?.id;
    if (!id) {
      throw new Error("the question is not stored yet");
    }
    return id;
  });
  await respondToOperatorRequest({ requestId, answer: "Yes", ...answered });
  expect(JSON.parse((await asked).content[0]?.text ?? "{}")).toMatchObject({ status: "answered", answer: "Yes" });
}

/** An answer to a question nobody waits on any more, delivered to the asking chat and steered into its running turn. */
async function answerJoinsRunningTurn(answered: Answered): Promise<boolean> {
  const delivered: Array<{ key: string; input: ReturnType<typeof operatorRequestTurnInput> }> = [];
  const uninstall = installOperatorChatBridge({
    appendPassive: async () => {},
    deliverTurn: async (params) => {
      delivered.push({ key: params.idempotencyKey, input: operatorRequestTurnInput(params.input) });
    },
    chatTitle: () => "Main",
  });
  try {
    const { requestId } = await askOperator({
      question: "Switch you to Sleep?",
      options: ["Yes", "No"],
      source: { kind: "agent", agentId: "main", sessionKey: CHAT },
    });
    await respondToOperatorRequest({ requestId, answer: "Yes", ...answered });
  } finally {
    uninstall();
  }
  const answer = delivered[0];
  if (!answer) {
    throw new Error("the answer was not delivered to the asking chat");
  }
  const messageOrigin = answer.input.origin;
  return joinRunningTurn((id) =>
    steerSystemEntryIntoActiveRun(id, toInputSystemEntry(answer.input, answer.key), { messageOrigin }),
  );
}

/** Starts a coding agent's turn, as its two delivery doors do. */
function startHarnessTurn(run: TurnOriginRun): () => void {
  const origin = readTurnOrigin({ sessionKey: HARNESS, trigger: "user", ...run });
  return holdHarnessTurnOrigin({ sessionKey: HARNESS, runId: RUN, origin });
}

async function call(params: Record<string, unknown>, sessionKey = CHAT): Promise<Record<string, unknown>> {
  const tool = createNotificationModesTool({ agentId: "main", sessionKey, runId: RUN });
  const result = await tool.execute("call", params);
  return JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>;
}

/** The call asks for the agent's confirm, changes nothing, and goes through with the token and a reason. */
async function expectAsksThenGoesThrough(params: Record<string, unknown>, why: RegExp, sessionKey = CHAT) {
  const before = getActiveContactMode()?.modeId;
  const asked = await call(params, sessionKey);
  const message = typeof asked.message === "string" ? asked.message : "";
  expect(asked).toMatchObject({ ok: false, error: "confirm_required" });
  expect(message).toMatch(why);
  expect(getActiveContactMode()?.modeId).toBe(before);
  const confirm = /confirm: "([^"]+)"/.exec(message)?.[1];
  const confirmed = await call({ ...params, confirm, reason: "The operator asked for it earlier today" }, sessionKey);
  expect(confirmed).toMatchObject({ ok: true });
  return confirmed;
}

function rule(channels: string[]) {
  return { channels, strategy: "all-at-once" as const };
}
const REACHABLE = { urgent: rule(["telegram"]), normal: rule([]), low: rule([]) };
const SILENT = { urgent: rule([]), normal: rule([]), low: rule([]) };
const ANOTHER_AGENT = /another agent's message started this turn/;

describe("notification_modes, by who started the turn", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-modes-agent-turn-"));
    vi.stubEnv("PLAYER_ONE_STATE_DIR", tmpDir);
    vi.stubEnv("PLAYER_ONE_HOME", tmpDir);
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(path.join(tmpDir, "orchestration.db"));
    hoisted.lastTurnOrigin = undefined;
    clearNotificationChannelsForTests();
    registerNotificationChannel({
      id: "telegram",
      declare: () => ({
        id: "telegram",
        label: "Telegram",
        addressing: { kind: "configured", fields: [{ key: "address", label: "Address" }], multiple: true },
        payload: { content: "full", markdown: true },
        answering: { modes: ["text-reply"] },
        canUpdate: true,
        navigation: { openItem: false, openChat: false, openFreshChat: false },
        testable: true,
      }),
      canDeliverNow: () => ({ ok: true }),
      deliver: async () => ({ ok: true }),
    });
    setOperatorConfigReader(() => ({ channels: {}, routing: {} }));
    setOperatorOutboundSender(async () => ({ ok: true }));
    ensureOperatorCard();
    await writeOperatorChannelConfig({
      channels: { telegram: [{ chat_id: "tg-1", account: "main" }] },
      routing: { urgent: ["telegram"], normal: ["telegram"], low: ["telegram"] },
    });
  });

  afterEach(() => {
    resetHarnessTurnOriginsForTests();
    resetRunTurnOriginsForTest();
    resetOperatorAnswerRunGateForTests();
    clearConfirmTokensForTest();
    clearNotificationChannelsForTests();
    stopOperatorDeadlineTimer();
    setOperatorConfigReader(null);
    setOperatorOutboundSender(null);
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
    vi.unstubAllEnvs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("asks for the agent's confirm on switch, end, save and delete when a teammate's message started the turn", async () => {
    startTurn({ inputProvenance: TEAMMATE });
    await expectAsksThenGoesThrough({ action: "switch", mode: "sleep", forMinutes: 30 }, ANOTHER_AGENT);
    await expectAsksThenGoesThrough({ action: "end" }, ANOTHER_AGENT);
    const saved = await expectAsksThenGoesThrough(
      { action: "save", name: "Flight", routing: REACHABLE },
      ANOTHER_AGENT,
    );
    const modeId = (saved.mode as { id: string }).id;
    await expectAsksThenGoesThrough({ action: "delete", modeId }, ANOTHER_AGENT);
  });

  it("asks when a coding agent's report started the turn", async () => {
    startTurn({ inputProvenance: HARNESS_REPORT });
    await expectAsksThenGoesThrough({ action: "switch", mode: "sleep" }, ANOTHER_AGENT);
  });

  it("asks in a coding agent's own chat when a teammate's message started the turn", async () => {
    startHarnessTurn({ inputProvenance: TEAMMATE });
    await expectAsksThenGoesThrough({ action: "switch", mode: "sleep" }, ANOTHER_AGENT, HARNESS);
  });

  it("takes one call once the operator's message joins such a turn, and still asks after another agent's", async () => {
    startTurn({ inputProvenance: TEAMMATE });
    joinRunningTurn((id) => steerIntoActiveRun(id, "More", { source: "inter_session", inputProvenance: TEAMMATE }));
    expect(await call({ action: "switch", mode: "sleep" })).toMatchObject({ error: "confirm_required" });

    joinRunningTurn(operatorSays);
    expect(await call({ action: "switch", mode: "sleep" })).toMatchObject({ ok: true });
  });

  it("takes one call once the operator's message joins a coding agent's turn", async () => {
    startHarnessTurn({ inputProvenance: TEAMMATE });
    const steer = { cfg: {} as PlayerOneConfig, sessionKey: HARNESS };

    await expect(steerIntoHarnessTurn({ ...steer, text: "More", inputProvenance: TEAMMATE })).resolves.toBe("injected");
    expect(await call({ action: "switch", mode: "sleep" }, HARNESS)).toMatchObject({ error: "confirm_required" });

    hoisted.steerTurn.mockResolvedValueOnce("failed");
    await expect(steerIntoHarnessTurn({ ...steer, ...TYPED, text: "Sleep" })).resolves.toBe("failed");
    expect(await call({ action: "switch", mode: "sleep" }, HARNESS)).toMatchObject({ error: "confirm_required" });

    await expect(steerIntoHarnessTurn({ ...steer, ...TYPED, text: "Sleep" })).resolves.toBe("injected");
    expect(await call({ action: "switch", mode: "sleep" }, HARNESS)).toMatchObject({ ok: true });
    expect(isOperatorAnswerBlockedForRun(RUN)).toBe(false);
  });

  it("asks again when the operator's message joined the earlier turn, under a run id the chat's turns share", async () => {
    const release = startTurn({ inputProvenance: TEAMMATE }, CHAT, RUN);
    joinRunningTurn(operatorSays);
    expect(await call({ action: "switch", mode: "sleep" })).toMatchObject({ ok: true });
    release();
    startTurn({ inputProvenance: TEAMMATE }, CHAT, RUN);
    expect(await call({ action: "switch", mode: "work" })).toMatchObject({ error: "confirm_required" });
  });

  it("asks again in a coding agent's next turn, also when the join settles late or an ordinary turn left its mark", async () => {
    const steer = { ...TYPED, cfg: {} as PlayerOneConfig, sessionKey: HARNESS, text: "Sleep" };
    const release = startHarnessTurn({ inputProvenance: TEAMMATE });
    await expect(steerIntoHarnessTurn(steer)).resolves.toBe("injected");
    expect(await call({ action: "switch", mode: "sleep" }, HARNESS)).toMatchObject({ ok: true });
    release();
    const releaseNext = startHarnessTurn({ inputProvenance: TEAMMATE });
    expect(await call({ action: "switch", mode: "work" }, HARNESS)).toMatchObject({ error: "confirm_required" });

    hoisted.steerTurn.mockImplementationOnce(async () => {
      releaseNext();
      startHarnessTurn({ inputProvenance: TEAMMATE });
      return "injected";
    });
    await expect(steerIntoHarnessTurn(steer)).resolves.toBe("injected");
    expect(await call({ action: "switch", mode: "work" }, HARNESS)).toMatchObject({ error: "confirm_required" });

    resetRunTurnOriginsForTest();
    const releaseOrdinary = startTurn({ inputProvenance: TEAMMATE }, CHAT, RUN);
    joinRunningTurn(operatorSays);
    releaseOrdinary();
    startHarnessTurn({ inputProvenance: TEAMMATE });
    expect(await call({ action: "switch", mode: "work" }, HARNESS)).toMatchObject({ error: "confirm_required" });
  });

  it("takes one call once the operator's answer to a question card joins the turn, and changes nothing for operator_answer", async () => {
    startTurn({ inputProvenance: TEAMMATE });
    expect(await call({ action: "switch", mode: "sleep" })).toMatchObject({ error: "confirm_required" });
    expect(await answerJoinsRunningTurn(AS_OPERATOR)).toBe(true);
    expect(await call({ action: "switch", mode: "sleep" })).toMatchObject({ ok: true });
    expect(isOperatorAnswerBlockedForRun(RUN)).toBe(true);
  });

  it("takes one call once operator_ask returns the operator's answer, also after a model fallback, and only in that turn", async () => {
    const release = startTurn({ inputProvenance: TEAMMATE });
    expect(await call({ action: "switch", mode: "sleep" })).toMatchObject({ error: "confirm_required" });
    await askAndAnswer(AS_OPERATOR);
    expect(await call({ action: "switch", mode: "sleep" })).toMatchObject({ ok: true });

    // A fallback attempt lets the turn go and holds it again under the same run id.
    release();
    const releaseFallback = startTurn({ inputProvenance: TEAMMATE });
    expect(await call({ action: "switch", mode: "work" })).toMatchObject({ ok: true });

    // The next turn of a chat whose turns share one run id.
    releaseFallback();
    startTurn({ inputProvenance: TEAMMATE }, CHAT, RUN);
    expect(await call({ action: "switch", mode: "sleep" })).toMatchObject({ error: "confirm_required" });
  });

  it("takes one call once operator_ask returns the operator's answer in a coding agent's turn, and asks in the next", async () => {
    const release = startHarnessTurn({ inputProvenance: TEAMMATE });
    expect(await call({ action: "switch", mode: "sleep" }, HARNESS)).toMatchObject({ error: "confirm_required" });
    await askAndAnswer(AS_OPERATOR, HARNESS);
    expect(await call({ action: "switch", mode: "sleep" }, HARNESS)).toMatchObject({ ok: true });
    release();
    startHarnessTurn({ inputProvenance: TEAMMATE });
    expect(await call({ action: "switch", mode: "work" }, HARNESS)).toMatchObject({ error: "confirm_required" });
  });

  it("still asks after an answer to a question card that was not given as the operator, by either way in", async () => {
    startTurn({ inputProvenance: TEAMMATE });
    await askAndAnswer(AS_ANOTHER);
    expect(await call({ action: "switch", mode: "sleep" })).toMatchObject({ error: "confirm_required" });
    expect(await answerJoinsRunningTurn(AS_ANOTHER)).toBe(false);
    expect(await call({ action: "switch", mode: "sleep" })).toMatchObject({ error: "confirm_required" });
  });

  it("takes one call on the operator's own message, in an ordinary chat and in a coding agent's", async () => {
    startTurn(TYPED);
    expect(await call({ action: "switch", mode: "sleep" })).toMatchObject({ ok: true });
    resetRunTurnOriginsForTest();
    startHarnessTurn(TYPED);
    expect(await call({ action: "switch", mode: "work" }, HARNESS)).toMatchObject({ ok: true });
  });

  it("takes one call in a helper the operator started with a typed command", async () => {
    startTurn(
      { inputProvenance: runtimeNoticeInputProvenance(SUBAGENTS_COMMAND_SOURCE_TOOL, CHAT, "operator") },
      HELPER,
    );
    expect(await call({ action: "switch", mode: "sleep" }, HELPER)).toMatchObject({ ok: true });
  });

  it("takes one call on the operator's scheduled task and timer", async () => {
    startTurn({
      trigger: "cron",
      inputProvenance: { kind: "internal_system", sourceChannel: "cron", origin: "operator" },
    });
    expect(await call({ action: "switch", mode: "sleep" })).toMatchObject({ ok: true });
    resetRunTurnOriginsForTest();
    startTurn({
      inputProvenance: { kind: "internal_system", origin: "operator" },
      inputSystemEntry: { type: "timer-callback", text: "Timer fired.", data: { source: "timer" } },
    });
    expect(await call({ action: "switch", mode: "work" })).toMatchObject({ ok: true });
  });

  it("takes one call on the operator's turn resumed after a gateway restart, in a chat, a coding agent's and a helper's", async () => {
    const restart: TurnOriginRun = { inputSystemEntry: { type: "gateway-restart", text: "Resuming." } };
    hoisted.lastTurnOrigin = "operator";
    startTurn(restart);
    expect(await call({ action: "switch", mode: "sleep" })).toMatchObject({ ok: true });
    resetRunTurnOriginsForTest();
    startHarnessTurn(restart);
    expect(await call({ action: "switch", mode: "work" }, HARNESS)).toMatchObject({ ok: true });
    resetRunTurnOriginsForTest();
    startTurn(
      { inputProvenance: runtimeNoticeInputProvenance("subagent_orphan_recovery", undefined, "operator") },
      HELPER,
    );
    expect(await call({ action: "switch", mode: "sleep" }, HELPER)).toMatchObject({ ok: true });
  });

  it("asks before end returns to a mode where Urgent has no channel, and not where it has one", async () => {
    startTurn(TYPED);
    const endsAt = new Date(Date.now() + 3_600_000).toISOString();
    const silent = createContactMode({ name: "Silent", routing: SILENT });
    switchContactMode({ modeId: silent.mode.id });
    switchContactMode({ modeId: "work", endsAt });
    await expectAsksThenGoesThrough({ action: "end" }, /Urgent notifications would have no reachable channel/);
    expect(getActiveContactMode()?.modeId).toBe(silent.mode.id);

    switchContactMode({ modeId: "work" });
    expect(await call({ action: "end" })).toMatchObject({ ok: true, ended: true });
    expect(getActiveContactMode()?.modeId).toBe("current");
  });

  it("does not ask when there is nothing to end", async () => {
    startTurn({ inputProvenance: TEAMMATE });
    expect(await call({ action: "end" })).toMatchObject({ ok: true, ended: false });
  });
});
