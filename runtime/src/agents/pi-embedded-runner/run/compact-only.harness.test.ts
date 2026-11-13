import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { scaleTestTimeout } from "../../../../test/helpers/timeout-scale.js";

/**
 * A run that only compacts sends the request this session's next turn would
 * send, up to where the last turn's request was measured, plus the compaction
 * instruction; and it leaves the transcript with the compaction and nothing
 * else (private-repo/1p/plans/session-compaction-strategies/sections/09-testing.md).
 *
 * Two real turns go to the test-harness provider (loopback, scripted, no
 * gateway) through the real embedded runner. Then the compaction service
 * starts a run that only compacts from the session's last turn, as "Compact
 * now" does with no turn running. A copy of the transcript taken before the
 * compaction then runs the next turn as it would have run: its request,
 * captured on the wire, is what the compaction call must repeat. This is the
 * test the plan left open: whether an attempt can build the turn's request and
 * stop before sending a message of its own.
 */

const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "compact-only-harness-"));
const previousEnv = {
  HOME: process.env.HOME,
  PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
  PLAYER_ONE_CONFIG_PATH: process.env.PLAYER_ONE_CONFIG_PATH,
  PLAYER_ONE_TEST_HARNESS_PROVIDER: process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER,
  PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT: process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT,
};
const HARNESS_PORT = 19_000 + (process.pid % 900);
process.env.HOME = tempHome;
process.env.PLAYER_ONE_STATE_DIR = path.join(tempHome, ".1p");
delete process.env.PLAYER_ONE_CONFIG_PATH;
process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER = "1";
process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT = String(HARNESS_PORT);
fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });

const { TEST_HARNESS_PROVIDER_ID } = await import("../../test-harness/catalog.js");
const { ensureTestHarnessServerStarted, stopTestHarnessServer, testHarnessServerState } =
  await import("../../test-harness/registry.js");
const { runEmbeddedPiAgent } = await import("../run.js");
const { liveSessionCompactionDeps, requestSessionCompaction } = await import("../../compaction-request.js");
const { readSessionLastTurn } = await import("./session-last-turn.js");
const { loadConfig } = await import("../../../config/config.js");
const { mutateSessionStoreEntry, resolveStorePath } = await import("../../../config/sessions.js");
const { getDefaultConfig, writePromptConfig } = await import("../../prompt-config/config.js");
const { LEAN_TOOL_KERNEL } = await import("../../tools/policy/lean-tool-kernel.js");
const { PLAYER_ONE_COMPACTION_CACHE_CALL_PURPOSE_MARKER } = await import("../../compaction-prompt.js");
const { readSystemEntryType } = await import("../../../sessions/system-entry-reader.js");
const { subscribeDomainEvents } = await import("../../../infra/domain-events/bus.js");
const { readCompactionStatusEdge } = await import("../../compaction-status.js");

const AGENT_ID = "dev";
const MODEL = "chat-128k";
const SESSION_ID = "00000000-0000-4000-8000-00000000c001";
const SESSION_KEY = `agent:${AGENT_ID}:aa:compact-only`;
const workspaceDir = path.join(tempHome, "workspace");
// Where every dispatcher puts them (`resolveAgentDir`, the agent's sessions
// folder): the run that only compacts takes its place from the live row and
// the configuration, and refuses a turn that names another.
const agentHome = path.join(process.env.PLAYER_ONE_STATE_DIR, "agents", AGENT_ID);
const agentDir = path.join(agentHome, "agent");
const sessionsDir = path.join(agentHome, "sessions");
const sessionFile = path.join(sessionsDir, "compact-only.jsonl");
const nextTurnFile = path.join(sessionsDir, "compact-only-next-turn.jsonl");
const CASE_BUDGET_MS = scaleTestTimeout(300_000);
const rawConfig = { agents: { list: [{ id: AGENT_ID }], defaults: { workspace: workspaceDir } } };

type WireMessage = { role?: string; content?: unknown };
type WireBody = { messages?: WireMessage[]; tools?: unknown[]; model?: string };

/** Every request the session sent, as the provider received it. */
function sentBodies(): WireBody[] {
  return (testHarnessServerState()?.getCaptures(SESSION_KEY) ?? []).map((capture) => capture.body as WireBody);
}

function isCompactionCall(body: WireBody): boolean {
  return JSON.stringify(body.messages?.at(-1)?.content ?? "").includes(PLAYER_ONE_COMPACTION_CACHE_CALL_PURPOSE_MARKER);
}

type TranscriptLine = { type?: string; message?: { role?: string }; customType?: string };

function transcript(file: string): TranscriptLine[] {
  return fs
    .readFileSync(file, "utf8")
    .split(/\r?\n/u)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as TranscriptLine);
}

/** The callbacks a channel delivery hangs on a turn; none may fire for a run that only compacts. */
function deliverySpies() {
  return {
    onPartialReply: vi.fn(),
    onAssistantMessageStart: vi.fn(),
    onBlockReply: vi.fn(),
    onBlockReplyFlush: vi.fn(),
    onReasoningStream: vi.fn(),
    onToolResult: vi.fn(),
    onAgentEvent: vi.fn(),
  };
}

describe("a run that only compacts", () => {
  let turn: Omit<Parameters<typeof runEmbeddedPiAgent>[0], "prompt" | "runId" | "sessionFile">;
  let secondTurnRequest: WireBody;
  let compactionRequest: WireBody;
  let nextTurnRequest: WireBody;
  let linesBefore: TranscriptLine[];
  let linesAfter: TranscriptLine[];
  let outcome: Awaited<ReturnType<typeof requestSessionCompaction>>;
  /** The chat's start and end of the compaction, as its clients hear them. */
  const announced: Array<{ type: string; episodeId: unknown }> = [];
  const secondTurnDelivery = deliverySpies();

  beforeAll(async () => {
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(sessionsDir, { recursive: true });
    // As the prompt dry run's harness: an agent whose kernel names tools this
    // harness builds, so the requests compared carry tools.
    fs.writeFileSync(path.join(process.env.PLAYER_ONE_STATE_DIR ?? "", "1p.json"), JSON.stringify(rawConfig));
    const workerConfig = getDefaultConfig("worker");
    await writePromptConfig(workspaceDir, {
      ...workerConfig,
      tools: { hinted: [], ...workerConfig.tools, forceLoaded: [...LEAN_TOOL_KERNEL, "read", "exec"] },
    });
    if (!ensureTestHarnessServerStarted()) {
      throw new Error("the test harness provider did not start");
    }
    // The row a dispatcher writes before the run starts.
    await mutateSessionStoreEntry({
      storePath: resolveStorePath(loadConfig().session?.store, { agentId: AGENT_ID }),
      sessionKey: SESSION_KEY,
      mutate: () => ({ sessionId: SESSION_ID, sessionFile, updatedAt: Date.now() }),
    });
    // The operator's own web chat, on the live configuration, as a turn runs it.
    turn = {
      agentId: AGENT_ID,
      trigger: "user",
      messageChannel: "webchat",
      origin: { provider: "webchat" },
      senderIsOwner: true,
      ownerAuthoritySource: "connection",
      attended: true,
      inputProvenance: { kind: "external_user", sourceChannel: "webchat" },
      workspaceDir,
      agentDir,
      config: loadConfig(),
      provider: TEST_HARNESS_PROVIDER_ID,
      model: MODEL,
      timeoutMs: scaleTestTimeout(120_000),
      sessionId: SESSION_ID,
      sessionKey: SESSION_KEY,
    };

    const first = await runEmbeddedPiAgent({ ...turn, sessionFile, prompt: "first question", runId: "co-turn-1" });
    expect(first.meta.error ?? null).toBeNull();
    const second = await runEmbeddedPiAgent({
      ...turn,
      ...secondTurnDelivery,
      sessionFile,
      prompt: "second question",
      runId: "co-turn-2",
    });
    expect(second.meta.error ?? null).toBeNull();
    secondTurnRequest = sentBodies().at(-1)!;
    // The session as the next turn would find it, had nothing compacted it.
    fs.copyFileSync(sessionFile, nextTurnFile);
    linesBefore = transcript(sessionFile);
    for (const spy of Object.values(secondTurnDelivery)) {
      spy.mockClear();
    }

    const requestsBefore = sentBodies().length;
    const stopListening = subscribeDomainEvents((event) => {
      if (event.type === "chat.compaction.start" || event.type === "chat.compaction.end") {
        announced.push({ type: event.type, episodeId: (event.payload as { episodeId?: unknown }).episodeId });
      }
    });
    try {
      outcome = await requestSessionCompaction(
        { sessionKey: SESSION_KEY, sessionId: SESSION_ID, source: "user" },
        liveSessionCompactionDeps({}),
      );
    } finally {
      stopListening();
    }
    const compactionRequests = sentBodies().slice(requestsBefore);
    expect(compactionRequests).toHaveLength(1);
    compactionRequest = compactionRequests[0]!;
    linesAfter = transcript(sessionFile);

    const next = await runEmbeddedPiAgent({
      ...turn,
      sessionFile: nextTurnFile,
      prompt: "third question",
      runId: "co-turn-3",
    });
    expect(next.meta.error ?? null).toBeNull();
    nextTurnRequest = sentBodies().at(-1)!;
  }, CASE_BUDGET_MS);

  afterAll(async () => {
    await stopTestHarnessServer();
    fs.rmSync(tempHome, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }, CASE_BUDGET_MS);

  it("repeats the session's last turn, as recorded", () => {
    const recorded = readSessionLastTurn([SESSION_KEY]);
    expect(recorded).toMatchObject({ sessionId: SESSION_ID, provider: TEST_HARNESS_PROVIDER_ID, model: MODEL });
    expect(outcome).toMatchObject({ status: "compacted", by: "cache_call" });
  });

  it("sends the next turn's request up to the cut, then the instruction as a message of its own", () => {
    expect(isCompactionCall(compactionRequest)).toBe(true);
    expect(isCompactionCall(nextTurnRequest)).toBe(false);
    const messages = compactionRequest.messages ?? [];
    const beforeInstruction = messages.slice(0, -1);
    // The system prompt rides as the first message on this wire, so the same
    // first messages mean the same system prompt.
    expect(beforeInstruction.length).toBeGreaterThan(1);
    expect(beforeInstruction).toEqual((nextTurnRequest.messages ?? []).slice(0, beforeInstruction.length));
    expect(compactionRequest.tools).toEqual(nextTurnRequest.tools);
    expect(compactionRequest.model).toBe(nextTurnRequest.model);
    expect(messages.at(-1)?.role).toBe("user");
  });

  it("cuts where the last turn's request ended, which is what the provider holds in its cache", () => {
    const beforeInstruction = (compactionRequest.messages ?? []).slice(0, -1);
    expect(beforeInstruction).toEqual(secondTurnRequest.messages);
    expect(compactionRequest.tools).toEqual(secondTurnRequest.tools);
  });

  it("leaves the transcript with the compaction and nothing else", () => {
    expect(linesAfter.slice(0, linesBefore.length)).toEqual(linesBefore);
    const added = linesAfter.slice(linesBefore.length);
    expect(added.filter((line) => line.type === "compaction")).toHaveLength(1);
    // No input, no reply, no hidden entry of a turn: every message added is
    // one of the compaction's own status entries.
    const addedMessages = added.filter((line) => line.type === "message");
    expect(addedMessages.length).toBeGreaterThan(0);
    for (const line of addedMessages) {
      expect(readSystemEntryType(line.message)).toBe("compaction");
    }
    expect(added.filter((line) => line.type !== "message" && line.type !== "compaction")).toEqual([]);
  });

  it("is one episode: the id the chat's start names is its end's and every entry's", () => {
    expect(outcome).toMatchObject({ status: "compacted" });
    const episodeId = "episodeId" in outcome ? outcome.episodeId : undefined;
    expect(announced).toEqual([
      { type: "chat.compaction.start", episodeId },
      { type: "chat.compaction.end", episodeId },
    ]);
    const operationIds = linesAfter.slice(linesBefore.length).flatMap((line) => {
      const edge = readCompactionStatusEdge(line.message);
      return edge ? [edge.operationId] : [];
    });
    expect(operationIds.length).toBeGreaterThan(0);
    expect(new Set(operationIds)).toEqual(new Set([episodeId]));
  });

  it("sends nothing to any channel: no delivery callback of the turn it repeats fires", () => {
    for (const [name, spy] of Object.entries(secondTurnDelivery)) {
      expect(spy, name).not.toHaveBeenCalled();
    }
  });
});
