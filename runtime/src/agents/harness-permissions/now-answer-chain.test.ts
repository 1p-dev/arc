/**
 * T-7c41d2e9a8b3 (Frank, 28 Nov 2026): a yes on a Now card carries the operator's authority exactly as a reply in
 * their own chat does, the work it leads to included. The live chain of 28 Nov, end to end: Live arc answers a
 * question an operator chat asked, the answer starts that chat's turn, the turn sends a teammate message, and the
 * teammate starts a coding harness.
 *
 * Everything on the way is real: the `operator.respondToRequest` handler and its connection rule, the request registry
 * over its SQLite, the answer's delivery (`returnOperatorAnswerToChat`), the bridge's queued input
 * (`operatorRequestTurnInput`), the queue's provenance for it (`systemInputProvenance`), the turn reader
 * (`readTurnOrigin`), the teammate sender's stamp (`resolveSenderTurnOrigin`) and the inside rule at the harness start
 * and the paired computer. Only the session store, the hosted-chat lookup, the agents' principals and the job store
 * are stated, as in `pr208-proof-handons.test.ts`.
 */

import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import type { TurnOrigin } from "../../sessions/message-origin.js";

const store = vi.hoisted(() => ({
  rows: new Map<string, Record<string, unknown>>(),
  hosted: new Set<string>(),
  principals: new Map<string, "local" | "sandboxed" | "none">(),
}));

vi.mock("../../config/sessions/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/sessions/store.js")>()),
  resolveSessionEntryByKey: (_storePath: string, sessionKey: string) => {
    const entry = store.rows.get(sessionKey);
    return entry ? { key: sessionKey, entry } : undefined;
  },
}));

vi.mock("../../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: () => undefined,
  readJobScheduledJobsForSession: () => ({}),
}));

vi.mock("../../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: (sessionKey: string | null | undefined) =>
    sessionKey && store.hosted.has(sessionKey) ? { sessionKey } : null,
}));

vi.mock("../policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../policy/local-resource-principal.js")>()),
  resolveAgentLocalResourcePrincipal: (agentId: string) => store.principals.get(agentId) ?? "local",
}));

const { closeOrchestrationDb, setOrchestrationDbPathForTests } =
  await import("../../player-one-db/orchestration-store.js");
const { askOperator, clearOperatorChannelAdapters, respondToOperatorRequest, setOperatorConfigReader } =
  await import("../../channels/operator/registry.js");
const { installOperatorChatBridge, operatorRequestTurnInput } =
  await import("../../channels/operator/request-entries.js");
const { operatorHandlers } = await import("../../gateway/server-methods/operator.js");
const { systemInputProvenance } = await import("../session-input/system-input-provenance.js");
const { readTurnOrigin, holdRunTurnOrigin, resetRunTurnOriginsForTest } = await import("../turn-origin.js");
const { recordSessionLastTurn, resetSessionLastTurnsForTests } =
  await import("../pi-embedded-runner/run/session-last-turn.js");
const { harnessTeammateStartRefusal } = await import("./index.js");
const { resolveOperatorDeviceDenial, insideTurnDrives } = await import("../tools/policy/operator-devices.js");
const { resolveSenderTurnOrigin } = await import("../team-chat/sender-turn-origin.js");
const { turnProvenanceStamp } = await import("../../sessions/message-origin.js");
const { withSessionPassOnMark } = await import("../tools/policy/inside-session.js");

type Delivered = Parameters<Parameters<typeof installOperatorChatBridge>[0]["deliverTurn"]>[0];

const cfg = { agents: { list: [{ id: "main" }, { id: "ops" }, { id: "visitor-bot" }] } } as unknown as PlayerOneConfig;

/** The operator's own chat with their main agent, and a teammate (Ops) it started. */
const MAI = "agent:main:main";
const OPS = "agent:ops:subagent:a2a-ops";
/** A chat a channel contact started, a group chat, and a sandboxed agent's chat. */
const CONTACT_WORK = "agent:main:subagent:contact-work";
const TELEGRAM_GROUP = "agent:main:telegram:group:-1001";
const VISITOR = "agent:visitor-bot:main";
const HARNESS = "agent:claude:acp:11111111-1111-4111-8111-111111111111";

/** Live arc's own connection: an app of this installation an owner's device opened. */
const LIVE_ARC = {
  connect: {
    minProtocol: 1,
    maxProtocol: 1,
    role: "operator",
    scopes: ["operator.read", "operator.write"],
    client: { id: "player-one-app", mode: "app", version: "1", platform: "web" },
  },
  internal: {
    app: {
      source: "arc" as const,
      name: "arc-live",
      title: "Live arc",
      mintedByOwner: true,
      credential: `appcred_${"a".repeat(32)}`, // secret-scan-ok -- a test mark, not a value
    },
  },
};

/** A coding harness answering on its API key (`decision_answer`). */
const MCP_HARNESS = {
  connect: { ...LIVE_ARC.connect, client: { id: "player-one-control-ui", mode: "ui", version: "1", platform: "web" } },
  internal: {
    apiKeyCaller: {
      keyId: "ak_1",
      contactId: "c-1",
      displayName: "Claude Code",
      scopes: [],
      allowedMethods: new Set(["operator.respondToRequest"]),
    },
  },
};

let tmpDir: string;
let delivered: Delivered[];
let uninstall: () => void;
let runs = 0;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "now-answer-chain-"));
  setOrchestrationDbPathForTests(nodePath.join(tmpDir, "test.db"));
  clearOperatorChannelAdapters();
  setOperatorConfigReader(() => ({ channels: {}, routing: {} }));
  delivered = [];
  uninstall = installOperatorChatBridge({
    appendPassive: async () => undefined,
    deliverTurn: async (params) => {
      delivered.push(params);
    },
    chatTitle: () => undefined,
  });
  // A dashboard chat's row records no origin; a teammate the operator started records theirs.
  store.rows.set(MAI, { sessionId: "s-mai", ownerAuthority: true });
  store.rows.set(OPS, { sessionId: "s-ops", spawnedBy: MAI, messageOrigin: "operator" });
  store.rows.set(HARNESS, { sessionId: "s-h", spawnedBy: OPS, messageOrigin: "operator" });
  // Mai's last turn before the answer: a message from another session with no stamp, which is outside. This is what
  // left the unstamped answer of 28 Nov 12:59 passed on.
  recordSessionLastTurn({
    sessionKey: MAI,
    sessionId: "s-mai",
    inputProvenance: { kind: "inter_session", sourceSessionKey: HARNESS, sourceTool: "harness-report" },
  } as never);
});

afterEach(() => {
  uninstall();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  setOperatorConfigReader(null);
  clearOperatorChannelAdapters();
  store.rows.clear();
  store.hosted.clear();
  store.principals.clear();
  resetRunTurnOriginsForTest();
  resetSessionLastTurnsForTests();
  nodeFs.rmSync(tmpDir, { recursive: true, force: true });
});

/** The asking chat asks the operator; the answer is given over `who`'s connection, through the real handler. */
async function answerOnCard(askingChat: string, who: unknown): Promise<Delivered> {
  const { requestId } = await askOperator({
    question: "Edit the CI runner token for the shared repos?",
    source: { kind: "agent", agentId: askingChat.split(":")[1] ?? "main", sessionKey: askingChat },
  });
  const respond = vi.fn();
  await operatorHandlers["operator.respondToRequest"]({
    params: { requestId, answer: "Done", via: "in-app" },
    respond,
    client: who as never,
    req: {} as never,
    context: {} as never,
    isWebchatConnect: () => false,
  });
  expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ ok: true, sourceHandled: true }));
  const one = delivered.at(-1);
  if (!one || one.sessionKey !== askingChat) {
    throw new Error("the answer reached no chat");
  }
  return one;
}

/** The turn the answer starts, as the session-input queue starts it and the runner reads it. */
function answerTurn(answer: Delivered): { runId: string; turn: TurnOrigin } {
  const input = operatorRequestTurnInput(answer.input);
  // As the runner holds it (`pi-embedded-runner/run.ts`): read, then marked when its session may pass nothing on.
  const turn = withSessionPassOnMark(
    readTurnOrigin({
      sessionKey: answer.sessionKey,
      inputSystemEntry: { type: input.type, text: input.text, idempotencyKey: answer.idempotencyKey },
      ...systemInputProvenance(input),
    }),
    answer.sessionKey,
  );
  runs += 1;
  const runId = `run:${answer.sessionKey}:${runs}`;
  holdRunTurnOrigin(runId, turn, answer.sessionKey);
  return { runId, turn };
}

/** A teammate message that turn sends, stamped by the real sender reader, and the turn it starts there. */
function teammateTurn(from: { runId: string }, senderKey: string, to: string): { runId: string; turn: TurnOrigin } {
  const senderOrigin = resolveSenderTurnOrigin({ agentSessionKey: senderKey, runId: from.runId });
  const turn = withSessionPassOnMark(
    readTurnOrigin({
      sessionKey: to,
      inputProvenance: {
        kind: "inter_session",
        sourceSessionKey: senderKey,
        sourceTool: "teammate",
        ...turnProvenanceStamp(senderOrigin),
      } as InputProvenance,
    }),
    to,
  );
  runs += 1;
  const runId = `run:${to}:${runs}`;
  holdRunTurnOrigin(runId, turn, to);
  return { runId, turn };
}

async function harnessStart(sessionKey: string, runId: string) {
  return await harnessTeammateStartRefusal(
    { starterKey: sessionKey, runId, cfg },
    { mayStartHarness: async () => true },
  );
}

describe("Live arc answer -> operator chat -> teammate send -> harness start", () => {
  it("the operator's answer on Live arc is the operator's turn, and the harness start it leads to is allowed", async () => {
    const answer = await answerOnCard(MAI, LIVE_ARC);
    expect(answer.input.origin).toBe("operator");

    const mai = answerTurn(answer);
    expect(mai.turn).toMatchObject({ origin: "operator", passedOn: false });
    expect(insideTurnDrives({ sessionKey: MAI, turn: mai.turn })).toBe(true);
    // The operator's own browser and computers, from the answer's turn.
    expect(resolveOperatorDeviceDenial({ sessionKey: MAI, runId: mai.runId, turnAct: true })).toBeUndefined();

    const ops = teammateTurn(mai, MAI, OPS);
    expect(ops.turn.origin).toBe("operator");
    expect(resolveOperatorDeviceDenial({ sessionKey: OPS, runId: ops.runId, turnAct: true })).toBeUndefined();
    expect(await harnessStart(OPS, ops.runId)).toBeNull();
  });

  it("control, the bug of 28 Nov: a non-operator answer carries an outside origin and is refused at every hop", async () => {
    const answer = await answerOnCard(MAI, MCP_HARNESS);
    expect(answer.input.origin).toBe("api");

    const mai = answerTurn(answer);
    expect(mai.turn.origin).toBe("api");
    expect(resolveOperatorDeviceDenial({ sessionKey: MAI, runId: mai.runId, turnAct: true })).toBe("outside-entry");
    const ops = teammateTurn(mai, MAI, OPS);
    expect(resolveOperatorDeviceDenial({ sessionKey: OPS, runId: ops.runId, turnAct: true })).toBe("passed-on");
    expect(await harnessStart(OPS, ops.runId)).not.toBeNull();
  });

  it("a non-operator answer never inherits an asking chat's inside lastTurnOrigin (T-4e8a2c6f1b93)", async () => {
    // Mai's last turn IS positively inside ("operator").
    store.rows.set(MAI, {
      sessionId: "s-mai",
      ownerAuthority: true,
      lastTurnStart: { sessionId: "s-mai", origin: "operator" },
    });
    recordSessionLastTurn({
      sessionKey: MAI,
      sessionId: "s-mai",
      senderIsOwner: true,
      ownerAuthoritySource: "connection",
    } as never);

    // Non-operator RPC answer (MCP harness decision_answer) carries "api", never inheriting "operator".
    const mcpAnswer = await answerOnCard(MAI, MCP_HARNESS);
    expect(mcpAnswer.input.origin).toBe("api");
    const mcpTurn = answerTurn(mcpAnswer);
    expect(mcpTurn.turn.origin).toBe("api");
    expect(insideTurnDrives({ sessionKey: MAI, turn: mcpTurn.turn })).toBe(false);
    expect(resolveOperatorDeviceDenial({ sessionKey: MAI, runId: mcpTurn.runId, turnAct: true })).toBeDefined();
    const opsFromMcp = teammateTurn(mcpTurn, MAI, OPS);
    expect(await harnessStart(OPS, opsFromMcp.runId)).not.toBeNull();

    // Non-operator channel answer without answeredAsOperator carries "contact", never inheriting "operator".
    const { requestId } = await askOperator({
      question: "Proceed with action?",
      source: { kind: "agent", agentId: "main", sessionKey: MAI },
    });
    await respondToOperatorRequest({ requestId, answer: "Yes", via: "telegram" });
    const channelAnswer = delivered.at(-1)!;
    expect(channelAnswer.input.origin).toBe("contact");
    const channelTurn = answerTurn(channelAnswer);
    expect(channelTurn.turn.origin).toBe("contact");
    expect(insideTurnDrives({ sessionKey: MAI, turn: channelTurn.turn })).toBe(false);
  });
});

describe("the operator's own answer leaves every other refusal standing", () => {
  it("in a chat a channel contact's turn started: still that contact's", async () => {
    store.rows.set(CONTACT_WORK, { sessionId: "s-cw", spawnedBy: MAI, messageOrigin: "direct" });
    const turn = answerTurn(await answerOnCard(CONTACT_WORK, LIVE_ARC));

    expect(turn.turn.origin).toBe("direct");
    expect(resolveOperatorDeviceDenial({ sessionKey: CONTACT_WORK, runId: turn.runId, turnAct: true })).toBeDefined();
    expect(await harnessStart(CONTACT_WORK, turn.runId)).not.toBeNull();
    const ops = teammateTurn(turn, CONTACT_WORK, OPS);
    expect(await harnessStart(OPS, ops.runId)).not.toBeNull();
  });

  it("in a group chat others write in: refused as a shared chat, and passes nothing inside on", async () => {
    store.rows.set(TELEGRAM_GROUP, { sessionId: "s-g", chatType: "group", ownerAuthority: true });
    const turn = answerTurn(await answerOnCard(TELEGRAM_GROUP, LIVE_ARC));

    expect(turn.turn.sessionRefused).toBe(true);
    expect(insideTurnDrives({ sessionKey: TELEGRAM_GROUP, turn: turn.turn })).toBe(false);
    expect(resolveOperatorDeviceDenial({ sessionKey: TELEGRAM_GROUP, runId: turn.runId, turnAct: true })).toBe(
      "shared-chat",
    );
    const ops = teammateTurn(turn, TELEGRAM_GROUP, OPS);
    expect(await harnessStart(OPS, ops.runId)).not.toBeNull();
  });

  it("in a sandboxed agent's chat: refused as not a local agent", async () => {
    store.principals.set("visitor-bot", "sandboxed");
    store.rows.set(VISITOR, { sessionId: "s-v" });
    const turn = answerTurn(await answerOnCard(VISITOR, LIVE_ARC));

    expect(resolveOperatorDeviceDenial({ sessionKey: VISITOR, runId: turn.runId, turnAct: true })).toBe(
      "not-local-agent",
    );
    expect(await harnessStart(VISITOR, turn.runId)).not.toBeNull();
  });

  it("in a chat hosted for another instance: refused as hosted", async () => {
    const hosted = "agent:main:aa:hosted-1";
    store.rows.set(hosted, { sessionId: "s-hosted" });
    store.hosted.add(hosted);
    const turn = answerTurn(await answerOnCard(hosted, LIVE_ARC));

    expect(resolveOperatorDeviceDenial({ sessionKey: hosted, runId: turn.runId, turnAct: true })).toBe("hosted-chat");
    expect(await harnessStart(hosted, turn.runId)).not.toBeNull();
  });
});
