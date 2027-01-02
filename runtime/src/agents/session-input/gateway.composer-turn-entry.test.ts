/**
 * The gateway's queue retires a composer row run as its own turn when that turn writes the row's user message, not
 * when the turn ends (D-3a7025f60c59). A picture pasted as inline bytes never steers, so it always takes this path,
 * as does any message the running reply refused to steer (while it compacted, say); on a long turn (a compaction,
 * many steps) it stayed "Delivering…" under its own bubble.
 *
 * Through the real gateway delivery service, its queue store and the real transcript event; the run itself is a
 * fake that writes the user row the way the transcript guard does and then stays running until the test ends it.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { emitAgentEvent } from "../../infra/agent-events.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import type { SubagentRunParams } from "../../plugins/runtime/types.js";
import { resetAllLanes } from "../../process/command-queue.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { emitSessionTranscriptUpdate } from "../../sessions/transcript-events.js";
import { captureEnv } from "../../test-utils/env.js";
import {
  __testing as cliActiveRunsTesting,
  markCliRunStarted,
  registerPendingCliRun,
  unregisterCliRun,
} from "../cli-active-runs.js";
import { resetSessionLastTurnsForTests } from "../pi-embedded-runner/run/session-last-turn.js";
import { resetRunTurnOriginsForTest } from "../turn-origin.js";
import { createGatewaySessionInputDeliveryService } from "./gateway.js";
import { createSessionInputQueueStore } from "./store.js";
import type { QueuedSessionInput } from "./types.js";

const OP_CHAT = "agent:main:aa:a8a053d2-0000-4000-8000-000000000017";
const OP_SESSION_ID = "s-op-chat-turn-entry";

const cfg = { agents: { list: [{ id: "main", default: true }] } } as PlayerOneConfig;

const fixture = vi.hoisted(() => ({
  sessions: new Map<string, Record<string, unknown>>(),
  dir: "",
}));

vi.mock("../../gateway/session-utils.js", () => ({
  loadSessionEntry: (sessionKey: string) => ({
    cfg,
    entry: fixture.sessions.get(sessionKey),
    canonicalKey: sessionKey,
    storePath: `${fixture.dir}/sessions.json`,
  }),
}));

vi.mock("../../config/sessions/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/sessions/store.js")>()),
  getSessionEntry: (_storePath: string, sessionKey: string) => fixture.sessions.get(sessionKey),
  loadSessionStore: () => Object.fromEntries(fixture.sessions.entries()),
  resolveSessionEntryByKey: (_storePath: string, sessionKey: string) => {
    const entry = fixture.sessions.get(sessionKey);
    return entry ? { entry, key: sessionKey } : undefined;
  },
}));

vi.mock("../../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: () => undefined,
  readJobScheduledJobsForSession: () => ({}),
}));

const OPERATOR_STEER_PROVENANCE: InputProvenance = {
  kind: "external_user",
  sourceChannel: "webchat",
  origin: "operator",
};

/** A 1x1 PNG, as the composer sends a pasted picture inline. */
const PICTURE = {
  mimeType: "image/png",
  fileName: "image (3).png",
  content: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
};

let envRestore: ReturnType<typeof captureEnv> | undefined;
const services: Array<{ stop(): void }> = [];

function startGateway(
  options: {
    writeRowOnStart?: boolean;
    isComposerSessionBusy?: () => boolean;
    beforeRunTurn?: (item: QueuedSessionInput) => (() => void) | undefined;
    runComposerCommand?: (item: QueuedSessionInput, signal: AbortSignal, onDispatchStart: () => void) => Promise<void>;
  } = {},
) {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
  const dispatched: SubagentRunParams[] = [];
  let endRun: () => void = () => {};
  const runEnded = new Promise<{ status: "ok" }>((resolve) => {
    endRun = () => resolve({ status: "ok" });
  });
  const store = createSessionInputQueueStore(getPlayerOneDb());
  const service = createGatewaySessionInputDeliveryService({
    store,
    logger,
    ...(options.isComposerSessionBusy ? { isComposerSessionBusy: options.isComposerSessionBusy } : {}),
    ...(options.beforeRunTurn ? { beforeRunTurn: options.beforeRunTurn } : {}),
    ...(options.runComposerCommand ? { runComposerCommand: options.runComposerCommand } : {}),
    subagent: { waitForRun: vi.fn(() => runEnded) },
    runFromStoredAuthority: vi.fn(async (params: SubagentRunParams) => {
      dispatched.push(params);
      if (options.writeRowOnStart !== false) {
        // The run writes its user message first, stamped with the delivery's client message id
        // (`applyClientMessageIdToUserMessage`), and then keeps running.
        emitSessionTranscriptUpdate({
          sessionFile: path.join(fixture.dir, `${OP_SESSION_ID}.jsonl`),
          sessionKey: params.sessionKey,
          message: { role: "user", content: params.message, clientMessageId: params.clientMessageId },
          messageId: "user-entry-1",
          messageSeq: 41,
        });
      }
      return { runId: params.idempotencyKey ?? "run-dispatched" };
    }),
  });
  services.push(service);
  return { service, store, dispatched, endRun };
}

/** As `chat.queue.enqueue` stores a pasted picture: inline bytes, so a turn of its own (`steerMode: "defer"`). */
function queuePicture(service: ReturnType<typeof startGateway>["service"], idempotencyKey: string) {
  return service.enqueueComposerMessage({
    delivery: {
      sessionKey: OP_CHAT,
      idempotencyKey,
      input: { kind: "user", text: "this tells me nothing?!", composerAttachments: [PICTURE] },
      steerMode: "defer",
    },
    displayText: "this tells me nothing?!",
    attachments: [PICTURE],
    steerMode: "defer",
    steerProvenance: OPERATOR_STEER_PROVENANCE,
  });
}

beforeEach(() => {
  envRestore = captureEnv(["PLAYER_ONE_STATE_DIR"]);
  fixture.dir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-composer-turn-entry-"));
  process.env.PLAYER_ONE_STATE_DIR = fixture.dir;
  setPlayerOneDbPathForTests(path.join(fixture.dir, "1p.db"));
  fixture.sessions.clear();
  fixture.sessions.set(OP_CHAT, { sessionId: OP_SESSION_ID, ownerAuthority: true });
  cliActiveRunsTesting.reset();
  resetSessionLastTurnsForTests();
  resetRunTurnOriginsForTest();
  resetAllLanes();
});

afterEach(() => {
  for (const service of services.splice(0)) {
    service.stop();
  }
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  cliActiveRunsTesting.reset();
  resetSessionLastTurnsForTests();
  resetRunTurnOriginsForTest();
  resetAllLanes();
  fixture.sessions.clear();
  envRestore?.restore();
  fs.rmSync(fixture.dir, { recursive: true, force: true });
});

describe("a picture queued while the agent is busy leaves the queue when its turn writes it", () => {
  it("is gone from the queue once its own turn writes it, though the turn runs on", async () => {
    const { service, store, dispatched, endRun } = startGateway();
    expect(queuePicture(service, "frank-picture").status).toBe("queued");

    service.start();
    void service.drainNow();
    await vi.waitFor(() => expect(dispatched).toHaveLength(1), { timeout: 10_000 });
    expect(dispatched[0]?.clientMessageId).toBe("frank-picture");

    // The turn is still running (its wait has not returned), and the message is in the thread.
    await vi.waitFor(() => expect(service.getComposerQueueSnapshot(OP_CHAT).items).toEqual([]), {
      timeout: 2_000,
    });
    expect(store.findComposerItemByKey(OP_CHAT, "frank-picture")).toBeDefined();

    endRun();
    await service.waitForIdle();
    expect(store.findComposerItemByKey(OP_CHAT, "frank-picture")).toBeUndefined();
    expect(service.getComposerQueueSnapshot(OP_CHAT).items).toEqual([]);
    expect(dispatched).toHaveLength(1);
  });

  it("marks ownTurnStarted at handoff when the chat is idle, before the user row is written", async () => {
    const { service, dispatched, endRun } = startGateway({
      writeRowOnStart: false,
      isComposerSessionBusy: () => false,
    });
    expect(queuePicture(service, "idle-own-turn").status).toBe("queued");

    service.start();
    void service.drainNow();
    await vi.waitFor(() => expect(dispatched).toHaveLength(1), { timeout: 10_000 });

    expect(service.getComposerQueueSnapshot(OP_CHAT).items[0]).toMatchObject({
      idempotencyKey: "idle-own-turn",
      state: "delivering",
      ownTurn: true,
      ownTurnStarted: true,
    });

    endRun();
    await service.waitForIdle();
  });

  it("waits for its own run's lifecycle start to mark ownTurnStarted when an earlier reply was still running", async () => {
    const { service, dispatched, endRun } = startGateway({
      writeRowOnStart: false,
      isComposerSessionBusy: () => true,
    });
    expect(queuePicture(service, "behind-reply-turn").status).toBe("queued");

    service.start();
    void service.drainNow();
    await vi.waitFor(() => expect(dispatched).toHaveLength(1), { timeout: 10_000 });

    const runId = dispatched[0]?.idempotencyKey;
    expect(runId).toBeTruthy();
    if (!runId) {
      throw new Error("expected dispatched runId");
    }
    expect(service.getComposerQueueSnapshot(OP_CHAT).items[0]).toMatchObject({
      idempotencyKey: "behind-reply-turn",
      state: "delivering",
      ownTurn: true,
    });
    expect(service.getComposerQueueSnapshot(OP_CHAT).items[0]?.ownTurnStarted).toBeUndefined();

    // Another run's lifecycle start does not mark this row as started.
    emitAgentEvent({ runId: "earlier-reply-run", stream: "lifecycle", data: { phase: "start" } });
    expect(service.getComposerQueueSnapshot(OP_CHAT).items[0]?.ownTurnStarted).toBeUndefined();

    // This row's own run starts -> ownTurnStarted turns on before its user row is written.
    emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "start" } });
    expect(service.getComposerQueueSnapshot(OP_CHAT).items[0]).toMatchObject({
      idempotencyKey: "behind-reply-turn",
      state: "delivering",
      ownTurn: true,
      ownTurnStarted: true,
    });

    endRun();
    await service.waitForIdle();
  });

  it("marks ownTurnStarted for a queued /command waiting behind an earlier reply once its own run starts", async () => {
    let commandDispatched = false;
    let finishCommand: () => void = () => {};
    const commandDone = new Promise<void>((resolve) => {
      finishCommand = resolve;
    });
    const { service } = startGateway({
      writeRowOnStart: false,
      isComposerSessionBusy: () => true,
      runComposerCommand: async (_item, _signal, onDispatchStart) => {
        onDispatchStart();
        commandDispatched = true;
        await commandDone;
      },
    });
    const queued = service.enqueueComposerMessage({
      delivery: {
        sessionKey: OP_CHAT,
        idempotencyKey: "cmd-behind-reply",
        input: { kind: "user", text: "/skill-run", isSlashCommand: true },
        steerMode: "defer",
      },
      displayText: "/skill-run",
      steerMode: "defer",
      steerProvenance: OPERATOR_STEER_PROVENANCE,
    });
    expect(queued.status).toBe("queued");

    service.start();
    void service.drainNow();
    await vi.waitFor(() => expect(commandDispatched).toBe(true), { timeout: 10_000 });

    expect(service.getComposerQueueSnapshot(OP_CHAT).items[0]).toMatchObject({
      idempotencyKey: "cmd-behind-reply",
      state: "delivering",
      ownTurn: true,
    });
    expect(service.getComposerQueueSnapshot(OP_CHAT).items[0]?.ownTurnStarted).toBeUndefined();

    emitAgentEvent({ runId: "earlier-reply-run", stream: "lifecycle", data: { phase: "start" } });
    expect(service.getComposerQueueSnapshot(OP_CHAT).items[0]?.ownTurnStarted).toBeUndefined();

    emitAgentEvent({ runId: "cmd-behind-reply", stream: "lifecycle", data: { phase: "start" } });
    expect(service.getComposerQueueSnapshot(OP_CHAT).items[0]).toMatchObject({
      idempotencyKey: "cmd-behind-reply",
      state: "delivering",
      ownTurn: true,
      ownTurnStarted: true,
    });

    finishCommand();
    await service.waitForIdle();
  });

  it("keeps other_chat waitReason and omits ownTurnStarted while waiting behind another chat", async () => {
    fixture.sessions.set(OP_CHAT, {
      sessionId: OP_SESSION_ID,
      ownerAuthority: true,
      providerOverride: "claude-cli",
    });

    const { service, dispatched, endRun } = startGateway({
      writeRowOnStart: false,
      isComposerSessionBusy: () => false,
      beforeRunTurn: () => {
        registerPendingCliRun({
          runId: "other-chat-cli-run",
          sessionKey: "agent:main:webchat:other-chat",
          provider: "claude-cli",
          backendId: "claude-cli",
          queueKey: "claude-cli",
          started: true,
          supportsResume: true,
          stopForOperator: () => false,
        });
        return undefined;
      },
    });
    expect(queuePicture(service, "cli-other-chat-wait").status).toBe("queued");

    service.start();
    void service.drainNow();
    await vi.waitFor(() => expect(dispatched).toHaveLength(1), { timeout: 10_000 });

    const runId = dispatched[0]?.idempotencyKey;
    expect(runId).toBeTruthy();
    if (!runId) {
      throw new Error("expected dispatched runId");
    }
    expect(service.getComposerQueueSnapshot(OP_CHAT).cliWaitReason).toBe("other_chat");
    expect(service.getComposerQueueSnapshot(OP_CHAT).items[0]).toMatchObject({
      idempotencyKey: "cli-other-chat-wait",
      state: "delivering",
      ownTurn: true,
      waitReason: "other_chat",
    });
    expect(service.getComposerQueueSnapshot(OP_CHAT).items[0]?.ownTurnStarted).toBeUndefined();

    registerPendingCliRun({
      runId,
      sessionKey: OP_CHAT,
      provider: "claude-cli",
      backendId: "claude-cli",
      queueKey: "claude-cli",
      started: false,
      supportsResume: true,
      stopForOperator: () => false,
    });
    expect(service.getComposerQueueSnapshot(OP_CHAT).items[0]?.waitReason).toBe("other_chat");
    expect(service.getComposerQueueSnapshot(OP_CHAT).items[0]?.ownTurnStarted).toBeUndefined();

    // Another chat finishes; ownTurnStarted waits until this chat's own run starts.
    unregisterCliRun("other-chat-cli-run");
    expect(service.getComposerQueueSnapshot(OP_CHAT).cliWaitReason).toBeUndefined();
    expect(service.getComposerQueueSnapshot(OP_CHAT).items[0]?.waitReason).toBeUndefined();
    expect(service.getComposerQueueSnapshot(OP_CHAT).items[0]?.ownTurnStarted).toBeUndefined();

    emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "start" } });
    markCliRunStarted(runId);
    expect(service.getComposerQueueSnapshot(OP_CHAT).items[0]).toMatchObject({
      idempotencyKey: "cli-other-chat-wait",
      state: "delivering",
      ownTurn: true,
      ownTurnStarted: true,
    });
    expect(service.getComposerQueueSnapshot(OP_CHAT).items[0]?.waitReason).toBeUndefined();

    unregisterCliRun(runId);
    endRun();
    await service.waitForIdle();
  });

  it("hides ownTurnStarted while other_chat waitReason is active after an idle handoff race", async () => {
    fixture.sessions.set(OP_CHAT, {
      sessionId: OP_SESSION_ID,
      ownerAuthority: true,
      providerOverride: "claude-cli",
    });

    const { service, dispatched, endRun } = startGateway({
      writeRowOnStart: false,
      isComposerSessionBusy: () => false,
    });
    expect(queuePicture(service, "cli-other-chat-race").status).toBe("queued");

    service.start();
    void service.drainNow();
    await vi.waitFor(() => expect(dispatched).toHaveLength(1), { timeout: 10_000 });

    const runId = dispatched[0]?.idempotencyKey;
    expect(runId).toBeTruthy();
    if (!runId) {
      throw new Error("expected dispatched runId");
    }
    expect(service.getComposerQueueSnapshot(OP_CHAT).items[0]?.ownTurnStarted).toBe(true);

    registerPendingCliRun({
      runId: "other-chat-race-run",
      sessionKey: "agent:main:webchat:other-chat",
      provider: "claude-cli",
      backendId: "claude-cli",
      queueKey: "claude-cli",
      started: true,
      supportsResume: true,
      stopForOperator: () => false,
    });
    registerPendingCliRun({
      runId,
      sessionKey: OP_CHAT,
      provider: "claude-cli",
      backendId: "claude-cli",
      queueKey: "claude-cli",
      started: false,
      supportsResume: true,
      stopForOperator: () => false,
    });
    expect(service.getComposerQueueSnapshot(OP_CHAT).cliWaitReason).toBe("other_chat");
    expect(service.getComposerQueueSnapshot(OP_CHAT).items[0]).toMatchObject({
      idempotencyKey: "cli-other-chat-race",
      state: "delivering",
      ownTurn: true,
      waitReason: "other_chat",
    });
    expect(service.getComposerQueueSnapshot(OP_CHAT).items[0]?.ownTurnStarted).toBeUndefined();

    unregisterCliRun("other-chat-race-run");
    markCliRunStarted(runId);
    expect(service.getComposerQueueSnapshot(OP_CHAT).items[0]).toMatchObject({
      idempotencyKey: "cli-other-chat-race",
      state: "delivering",
      ownTurn: true,
      ownTurnStarted: true,
    });
    expect(service.getComposerQueueSnapshot(OP_CHAT).items[0]?.waitReason).toBeUndefined();

    unregisterCliRun(runId);
    endRun();
    await service.waitForIdle();
  });
});
