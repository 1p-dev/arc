import { afterEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { createSessionInputDeliveryService } from "./service.js";
import { createSessionInputQueueStore } from "./store.js";
import type { QueueSnapshot } from "./types.js";

const OPERATOR: InputProvenance = { kind: "external_user", sourceChannel: "webchat", origin: "operator" };
const AGENT_PROVENANCE: InputProvenance = {
  kind: "inter_session",
  sourceSessionKey: "agent:helper:subagent:1",
  sourceTool: "teammate_send",
};

type MockActiveRun = {
  runId: string;
  sessionKey: string;
  provider: string;
  queueKey: string;
  started: boolean;
  supportsResume: boolean;
  savedSessionId?: string;
  stopForOperator: () => boolean;
};

type MockCliInspectState =
  | { kind: "none" }
  | { kind: "running_resumable"; runId: string; provider: string; sessionId: string }
  | { kind: "running_unresumable"; runId: string; provider: string }
  | { kind: "waiting_behind_other_chat"; blockingSessionKey: string; queueKey: string; ownRunQueued: boolean };

function createMockCliRegistry() {
  const runs = new Map<string, MockActiveRun>();
  const listeners = new Set<(sessionKey?: string) => void>();

  const notify = (sessionKey?: string) => {
    for (const listener of Array.from(listeners)) {
      listener(sessionKey);
    }
  };

  return {
    register(run: MockActiveRun) {
      runs.set(run.runId, { ...run, sessionKey: run.sessionKey.toLowerCase() });
      notify(run.sessionKey.toLowerCase());
    },
    markStarted(runId: string) {
      const existing = runs.get(runId);
      if (existing) {
        existing.started = true;
        notify(existing.sessionKey);
      }
    },
    markSessionSaved(runId: string, sessionId: string) {
      const existing = runs.get(runId);
      if (existing) {
        existing.savedSessionId = sessionId;
        notify(existing.sessionKey);
      }
    },
    unregister(runId: string) {
      const existing = runs.get(runId);
      if (existing) {
        runs.delete(runId);
        notify(existing.sessionKey);
      }
    },
    inspect(sessionKey: string, queueKey?: string): MockCliInspectState {
      const key = sessionKey.toLowerCase();
      const all = Array.from(runs.values());
      const own = all.find((run) => run.sessionKey === key);
      if (own) {
        if (own.started) {
          return own.supportsResume && own.savedSessionId
            ? { kind: "running_resumable", runId: own.runId, provider: own.provider, sessionId: own.savedSessionId }
            : { kind: "running_unresumable", runId: own.runId, provider: own.provider };
        }
        const blocker = all.find((run) => run.queueKey === own.queueKey && run.sessionKey !== key);
        if (blocker) {
          return {
            kind: "waiting_behind_other_chat",
            blockingSessionKey: blocker.sessionKey,
            queueKey: own.queueKey,
            ownRunQueued: true,
          };
        }
        return { kind: "none" };
      }
      if (queueKey) {
        const blocker = all.find((run) => run.queueKey === queueKey && run.sessionKey !== key);
        if (blocker) {
          return {
            kind: "waiting_behind_other_chat",
            blockingSessionKey: blocker.sessionKey,
            queueKey,
            ownRunQueued: false,
          };
        }
      }
      return { kind: "none" };
    },
    stop(sessionKey: string, runId: string): boolean {
      const run = runs.get(runId);
      if (!run || run.sessionKey !== sessionKey.toLowerCase() || !run.started) {
        return false;
      }
      return run.stopForOperator();
    },
    subscribe(listener: (sessionKey?: string) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    reset() {
      runs.clear();
      listeners.clear();
    },
  };
}

function waitFor(condition: () => boolean, timeoutMs = 4_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const poll = () => {
      if (condition()) {
        resolve();
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error("Timed out waiting for condition"));
        return;
      }
      setTimeout(poll, 10);
    };
    poll();
  });
}

describe("session-input service command-line operator stop decisions", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const cleanup of cleanups.splice(0).toReversed()) {
      cleanup();
    }
  });

  function createHarness(options: {
    ownChats?: ReadonlySet<string>;
    queueKeys?: ReadonlyMap<string, string>;
    pollMs?: number;
    onRunTurn?: (sessionKey: string, text: string) => Promise<void> | void;
    trySteer?: Parameters<typeof createSessionInputDeliveryService>[0]["trySteer"];
    releaseArmedSteer?: Parameters<typeof createSessionInputDeliveryService>[0]["releaseArmedSteer"];
  }) {
    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    migratePlayerOneDb(db);
    const store = createSessionInputQueueStore(db);
    const cli = createMockCliRegistry();
    const snapshots: QueueSnapshot[] = [];
    const runTurns: Array<{ sessionKey: string; text: string; composerItem: boolean }> = [];
    const trySteer = vi.fn(options.trySteer ?? (() => false));
    const stopSpy = vi.fn((sessionKey: string, runId: string) => cli.stop(sessionKey, runId));

    const service = createSessionInputDeliveryService({
      store,
      logger: { debug: () => {}, info: () => {}, warn: () => {} },
      pollMs: options.pollMs ?? 50,
      hasPersisted: () => false,
      trySteer,
      ...(options.releaseArmedSteer ? { releaseArmedSteer: options.releaseArmedSteer } : {}),
      runTurn: async (item, _signal, onDispatchStart) => {
        onDispatchStart();
        const text = item.payload.input.text;
        runTurns.push({ sessionKey: item.sessionKey, text, composerItem: item.composerItem === true });
        await options.onRunTurn?.(item.sessionKey, text);
      },
      appendFailureNotice: () => Promise.resolve(),
      onComposerQueueSnapshot: (snapshot) => {
        snapshots.push(snapshot);
      },
      isOperatorsOwnChat: (sessionKey) => options.ownChats?.has(sessionKey) ?? false,
      inspectCliTurn: (sessionKey) => cli.inspect(sessionKey, options.queueKeys?.get(sessionKey)),
      stopCliTurn: stopSpy,
      subscribeCliTurnState: (listener) => cli.subscribe(listener),
    });
    service.start();
    cleanups.push(() => {
      service.stop();
      cli.reset();
      db.close();
    });

    return { db, store, cli, service, snapshots, runTurns, trySteer, stopSpy };
  }

  it("stops a resumable CLI turn for the operator and runs ahead of waiting agent mail", async () => {
    const chatA = "agent:main:main";
    const { cli, service, runTurns, trySteer, stopSpy } = createHarness({
      ownChats: new Set([chatA]),
    });

    let finishStoppedTurn!: () => void;
    const stopCalled = vi.fn(() => true);
    cli.register({
      runId: "cli-run-1",
      sessionKey: chatA,
      provider: "claude-cli",
      queueKey: "claude-cli",
      started: true,
      supportsResume: true,
      savedSessionId: "claude-sid-1",
      stopForOperator: () => {
        stopCalled();
        void new Promise<void>((resolve) => {
          finishStoppedTurn = resolve;
        }).then(() => {
          cli.unregister("cli-run-1");
        });
        return true;
      },
    });

    // Queue a waiting agent message before the operator writes.
    service.deliver({
      sessionKey: chatA,
      idempotencyKey: "agent-msg-1",
      input: { kind: "user", text: "Agent update", inputProvenance: AGENT_PROVENANCE },
      steerMode: "defer",
    });

    const enqueued = service.enqueueComposerMessage({
      delivery: {
        sessionKey: chatA,
        idempotencyKey: "op-msg-1",
        input: { kind: "user", text: "Stop and do this instead" },
      },
      steerMode: "interrupt",
      steerProvenance: OPERATOR,
      operatorConnection: true,
      composerAuthor: { ownerAuthority: true },
    });

    expect(enqueued.status).toBe("queued");
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(stopSpy).toHaveBeenCalledWith(chatA, "cli-run-1");
    expect(stopCalled).toHaveBeenCalledTimes(1);
    expect(trySteer).not.toHaveBeenCalled();

    // While the stopped CLI turn is still unwinding, neither the agent message nor the operator message runs.
    await service.drainNow();
    expect(runTurns).toEqual([]);

    // Once the stopped CLI turn finishes unwinding, the operator's message runs first.
    finishStoppedTurn();
    await waitFor(() => runTurns.length === 2);
    expect(runTurns.map((entry) => entry.text)).toEqual(["Stop and do this instead", "Agent update"]);
  });

  it("never stops a running CLI turn for an agent message or a non-owner composer message", async () => {
    const chatA = "agent:main:main";
    const { cli, service, stopSpy } = createHarness({
      ownChats: new Set([chatA]),
    });

    const stopForOperator = vi.fn(() => true);
    cli.register({
      runId: "cli-run-2",
      sessionKey: chatA,
      provider: "claude-cli",
      queueKey: "claude-cli",
      started: true,
      supportsResume: true,
      savedSessionId: "claude-sid-2",
      stopForOperator,
    });

    service.deliver({
      sessionKey: chatA,
      idempotencyKey: "agent-interrupt-1",
      input: { kind: "user", text: "Teammate ping", inputProvenance: AGENT_PROVENANCE },
      steerMode: "interrupt",
    });
    expect(stopSpy).not.toHaveBeenCalled();
    expect(stopForOperator).not.toHaveBeenCalled();

    const nonOwner = service.enqueueComposerMessage({
      delivery: {
        sessionKey: chatA,
        idempotencyKey: "non-owner-msg-1",
        input: { kind: "user", text: "Guest message" },
      },
      steerMode: "interrupt",
      composerAuthor: { ownerAuthority: false },
    });

    expect(stopSpy).not.toHaveBeenCalled();
    expect(stopForOperator).not.toHaveBeenCalled();
    expect(nonOwner.queue.cliWaitReason).toBe("after_reply");
    expect(nonOwner.item).toMatchObject({
      state: "queued",
      ownTurn: true,
      waitReason: "after_reply",
      editable: true,
      cancellable: true,
    });

    cli.unregister("cli-run-2");
    await service.waitForIdle();
  });

  it("does not stop a CLI turn outside the operator's own chat and sets after_reply", async () => {
    const groupChat = "agent:main:slack:group:engineering";
    const { cli, service, runTurns, stopSpy } = createHarness({
      ownChats: new Set(["agent:main:main"]),
    });

    const stopForOperator = vi.fn(() => true);
    cli.register({
      runId: "cli-group-run-1",
      sessionKey: groupChat,
      provider: "claude-cli",
      queueKey: "claude-cli",
      started: true,
      supportsResume: true,
      savedSessionId: "claude-group-sid-1",
      stopForOperator,
    });

    const enqueued = service.enqueueComposerMessage({
      delivery: {
        sessionKey: groupChat,
        idempotencyKey: "op-group-msg-1",
        input: { kind: "user", text: "Operator message in group" },
      },
      steerMode: "interrupt",
      steerProvenance: OPERATOR,
      operatorConnection: true,
      composerAuthor: { ownerAuthority: true },
    });

    expect(stopSpy).not.toHaveBeenCalled();
    expect(stopForOperator).not.toHaveBeenCalled();
    expect(enqueued.queue.cliWaitReason).toBe("after_reply");
    expect(enqueued.item).toMatchObject({
      state: "queued",
      ownTurn: true,
      waitReason: "after_reply",
    });

    await service.drainNow();
    expect(runTurns).toEqual([]);

    cli.unregister("cli-group-run-1");
    await waitFor(() => runTurns.length === 1);
    expect(runTurns[0]?.text).toBe("Operator message in group");
    expect(service.getComposerQueueSnapshot(groupChat).cliWaitReason).toBeUndefined();
  });

  it("never stops another chat holding the shared CLI queue and clears other_chat when it ends", async () => {
    const chatA = "agent:main:webchat:chat-a";
    const chatB = "agent:main:webchat:chat-b";
    const { cli, service, runTurns, stopSpy } = createHarness({
      ownChats: new Set([chatA, chatB]),
      queueKeys: new Map([
        [chatA, "claude-cli"],
        [chatB, "claude-cli"],
      ]),
    });

    const stopChatB = vi.fn(() => true);
    cli.register({
      runId: "cli-chat-b-1",
      sessionKey: chatB,
      provider: "claude-cli",
      queueKey: "claude-cli",
      started: true,
      supportsResume: true,
      savedSessionId: "claude-sid-b",
      stopForOperator: stopChatB,
    });

    const enqueued = service.enqueueComposerMessage({
      delivery: {
        sessionKey: chatA,
        idempotencyKey: "op-chat-a-1",
        input: { kind: "user", text: "Message in chat A" },
      },
      steerMode: "interrupt",
      steerProvenance: OPERATOR,
      operatorConnection: true,
      composerAuthor: { ownerAuthority: true },
    });

    expect(stopSpy).not.toHaveBeenCalled();
    expect(stopChatB).not.toHaveBeenCalled();
    expect(enqueued.queue.cliWaitReason).toBe("other_chat");
    expect(enqueued.item).toMatchObject({
      state: "queued",
      ownTurn: true,
      waitReason: "other_chat",
      editable: true,
      cancellable: true,
    });

    await service.drainNow();
    expect(runTurns).toEqual([]);

    cli.unregister("cli-chat-b-1");
    await waitFor(() => runTurns.length === 1);
    expect(runTurns[0]?.text).toBe("Message in chat A");
    expect(service.getComposerQueueSnapshot(chatA).cliWaitReason).toBeUndefined();
  });

  it("lets an unresumable CLI turn finish with after_reply, and stops once a session id is saved", async () => {
    const chatA = "agent:main:main";
    const { cli, service, runTurns, snapshots, stopSpy } = createHarness({
      ownChats: new Set([chatA]),
    });

    // Part A: backend without resume stays running_unresumable until it finishes.
    const stopCustom = vi.fn(() => true);
    cli.register({
      runId: "cli-custom-1",
      sessionKey: chatA,
      provider: "custom-cli",
      queueKey: "custom-cli",
      started: true,
      supportsResume: false,
      stopForOperator: stopCustom,
    });

    const enqueuedCustom = service.enqueueComposerMessage({
      delivery: {
        sessionKey: chatA,
        idempotencyKey: "op-after-custom",
        input: { kind: "user", text: "After unresumable turn" },
      },
      steerMode: "interrupt",
      steerProvenance: OPERATOR,
      operatorConnection: true,
      composerAuthor: { ownerAuthority: true },
    });

    expect(stopSpy).not.toHaveBeenCalled();
    expect(stopCustom).not.toHaveBeenCalled();
    expect(enqueuedCustom.queue.cliWaitReason).toBe("after_reply");
    expect(enqueuedCustom.item).toMatchObject({
      state: "queued",
      ownTurn: true,
      waitReason: "after_reply",
    });

    await service.drainNow();
    expect(runTurns).toEqual([]);

    cli.unregister("cli-custom-1");
    await waitFor(() => runTurns.length === 1);
    expect(runTurns[0]?.text).toBe("After unresumable turn");

    // Part B: Codex-like turn starts running_unresumable (no thread_id yet), then saves its session id.
    const stopCodex = vi.fn(() => {
      cli.unregister("cli-codex-1");
      return true;
    });
    cli.register({
      runId: "cli-codex-1",
      sessionKey: chatA,
      provider: "codex-cli",
      queueKey: "codex-cli",
      started: false,
      supportsResume: true,
      stopForOperator: stopCodex,
    });
    cli.markStarted("cli-codex-1");

    const enqueuedCodex = service.enqueueComposerMessage({
      delivery: {
        sessionKey: chatA,
        idempotencyKey: "op-codex-stop",
        input: { kind: "user", text: "Stop codex once thread id exists" },
      },
      steerMode: "interrupt",
      steerProvenance: OPERATOR,
      operatorConnection: true,
      composerAuthor: { ownerAuthority: true },
    });

    expect(stopCodex).not.toHaveBeenCalled();
    expect(enqueuedCodex.queue.cliWaitReason).toBe("after_reply");
    expect(enqueuedCodex.item?.waitReason).toBe("after_reply");

    // Once thread.started saves the session id, service.ts immediately stops the turn and runs the operator's message.
    cli.markSessionSaved("cli-codex-1", "01a2ad5a-0000-4000-8000-000000000099");
    expect(stopCodex).toHaveBeenCalledTimes(1);
    expect(snapshots.some((snap) => snap.cliWaitReason === undefined)).toBe(true);
    await waitFor(() => runTurns.length === 2);
    expect(runTurns[1]?.text).toBe("Stop codex once thread id exists");
  });

  it("keeps a pre-existing burst message from killing the started CLI turn while a new one stops it", async () => {
    const chatA = "agent:main:webchat:burst";
    const chatB = "agent:main:webchat:blocker";
    let releaseTurn1!: () => void;
    let cliRef!: ReturnType<typeof createMockCliRegistry>;
    const turn1Stopped = vi.fn(() => {
      cliRef.unregister("cli-burst-turn-1");
      releaseTurn1();
      return true;
    });

    const { cli, service, runTurns } = createHarness({
      ownChats: new Set([chatA, chatB]),
      queueKeys: new Map([
        [chatA, "claude-cli"],
        [chatB, "claude-cli"],
      ]),
      onRunTurn: async (sessionKey, text) => {
        if (sessionKey === chatA && text === "First in burst") {
          await new Promise<void>((resolve) => {
            releaseTurn1 = resolve;
            cliRef.register({
              runId: "cli-burst-turn-1",
              sessionKey: chatA,
              provider: "claude-cli",
              queueKey: "claude-cli",
              started: true,
              supportsResume: true,
              savedSessionId: "sid-burst-1",
              stopForOperator: turn1Stopped,
            });
          });
        }
      },
    });
    cliRef = cli;

    // Block chatA behind chatB so both burst messages are queued before Turn 1 starts.
    cli.register({
      runId: "cli-blocker-1",
      sessionKey: chatB,
      provider: "claude-cli",
      queueKey: "claude-cli",
      started: true,
      supportsResume: true,
      savedSessionId: "sid-blocker",
      stopForOperator: () => true,
    });

    service.enqueueComposerMessage({
      delivery: { sessionKey: chatA, idempotencyKey: "burst-1", input: { kind: "user", text: "First in burst" } },
      steerMode: "interrupt",
      steerProvenance: OPERATOR,
      operatorConnection: true,
      composerAuthor: { ownerAuthority: true },
    });
    service.enqueueComposerMessage({
      delivery: { sessionKey: chatA, idempotencyKey: "burst-2", input: { kind: "user", text: "Second in burst" } },
      steerMode: "interrupt",
      steerProvenance: OPERATOR,
      operatorConnection: true,
      composerAuthor: { ownerAuthority: true },
    });

    cli.unregister("cli-blocker-1");
    await waitFor(() => runTurns.length === 1);
    expect(runTurns[0]?.text).toBe("First in burst");
    // Pre-existing Second in burst must NOT kill First in burst.
    expect(turn1Stopped).not.toHaveBeenCalled();
    const snapWhileRunning = service.getComposerQueueSnapshot(chatA);
    expect(snapWhileRunning.cliWaitReason).toBe("after_reply");
    const deliveringRow = snapWhileRunning.items.find((item) => item.idempotencyKey === "burst-1");
    const waitingBurstRow = snapWhileRunning.items.find((item) => item.idempotencyKey === "burst-2");
    expect(deliveringRow?.waitReason).toBeUndefined();
    expect(waitingBurstRow?.waitReason).toBe("after_reply");

    // Typing a new Third message AFTER Turn 1 started DOES stop Turn 1.
    service.enqueueComposerMessage({
      delivery: { sessionKey: chatA, idempotencyKey: "burst-3", input: { kind: "user", text: "New interruption" } },
      steerMode: "interrupt",
      steerProvenance: OPERATOR,
      operatorConnection: true,
      composerAuthor: { ownerAuthority: true },
    });
    expect(turn1Stopped).toHaveBeenCalledTimes(1);

    await waitFor(() => runTurns.length === 3);
    expect(runTurns.map((entry) => entry.text)).toEqual(["First in burst", "Second in burst", "New interruption"]);
  });

  it("stops a resumable CLI turn for a FIFO-armed operator row disarmed during reconcile", async () => {
    const chatA = "agent:main:main";
    let armedCount = 0;
    let releaseArmedCalls = 0;
    let cliRef!: ReturnType<typeof createMockCliRegistry>;
    const { cli, service, runTurns, stopSpy } = createHarness({
      ownChats: new Set([chatA]),
      trySteer: (_item, callbacks) => {
        if (cliRef.inspect(chatA).kind === "none" && armedCount === 0) {
          armedCount += 1;
          callbacks.onArmed?.();
          return true;
        }
        return false;
      },
      releaseArmedSteer: () => {
        releaseArmedCalls += 1;
      },
    });
    cliRef = cli;

    // Enqueue with steerMode "allow" so the row enters FIFO `inFlight` and arms before the CLI run registers.
    service.enqueueComposerMessage({
      delivery: {
        sessionKey: chatA,
        idempotencyKey: "armed-before-cli",
        input: { kind: "user", text: "Operator message armed before CLI" },
      },
      steerMode: "allow",
      steerProvenance: OPERATOR,
      operatorConnection: true,
      composerAuthor: { ownerAuthority: true },
    });

    await waitFor(() => armedCount === 1);
    expect(runTurns).toEqual([]);

    const stopForOperator = vi.fn(() => {
      queueMicrotask(() => cli.unregister("cli-after-arm"));
      return true;
    });
    cli.register({
      runId: "cli-after-arm",
      sessionKey: chatA,
      provider: "claude-cli",
      queueKey: "claude-cli",
      started: true,
      supportsResume: true,
      savedSessionId: "sid-after-arm",
      stopForOperator,
    });

    expect(releaseArmedCalls).toBeGreaterThanOrEqual(1);
    expect(stopSpy).toHaveBeenCalledWith(chatA, "cli-after-arm");
    expect(stopForOperator).toHaveBeenCalledTimes(1);

    await waitFor(() => runTurns.length === 1);
    expect(runTurns[0]?.text).toBe("Operator message armed before CLI");
  });

  it("treats a finishing CLI turn whose stop returns false as waiting after reply and wakes on release", async () => {
    const chatA = "agent:main:main";
    const { cli, service, runTurns, stopSpy } = createHarness({
      ownChats: new Set([chatA]),
      pollMs: 60_000,
    });

    const finishingStop = vi.fn(() => false);
    cli.register({
      runId: "cli-finishing-1",
      sessionKey: chatA,
      provider: "claude-cli",
      queueKey: "claude-cli",
      started: true,
      supportsResume: true,
      savedSessionId: "sid-finishing-1",
      stopForOperator: finishingStop,
    });

    service.enqueueComposerMessage({
      delivery: {
        sessionKey: chatA,
        idempotencyKey: "msg-while-finishing",
        input: { kind: "user", text: "Message while CLI turn is finishing" },
      },
      steerMode: "interrupt",
      steerProvenance: OPERATOR,
      operatorConnection: true,
      composerAuthor: { ownerAuthority: true },
    });

    expect(stopSpy).toHaveBeenCalledWith(chatA, "cli-finishing-1");
    expect(finishingStop).toHaveBeenCalled();
    expect(runTurns).toEqual([]);
    const snapshot = service.getComposerQueueSnapshot(chatA);
    expect(snapshot.cliWaitReason).toBe("after_reply");
    expect(snapshot.items[0]?.waitReason).toBe("after_reply");

    // Releasing the finishing CLI turn must wake the queued message immediately (pollMs is 60s).
    cli.unregister("cli-finishing-1");
    await waitFor(() => runTurns.length === 1);
    expect(runTurns[0]?.text).toBe("Message while CLI turn is finishing");
    expect(service.getComposerQueueSnapshot(chatA).cliWaitReason).toBeUndefined();
  });

  it("reconciles before publishing on Try-again and returns the wait reason on retried and no-op calls", async () => {
    const chatA = "agent:main:main";
    const { store, cli, service, snapshots, runTurns } = createHarness({
      ownChats: new Set([chatA]),
      pollMs: 60_000,
    });

    const enqueued = service.enqueueComposerMessage({
      delivery: {
        sessionKey: chatA,
        idempotencyKey: "failed-try-again-1",
        input: { kind: "user", text: "Retry while finishing CLI turn runs" },
      },
      steerMode: "defer",
      steerProvenance: OPERATOR,
      operatorConnection: true,
      composerAuthor: { ownerAuthority: true },
    });
    expect(
      store.updateComposerItemFields({
        deliveryId: enqueued.deliveryId,
        sessionKey: chatA,
        deliveryIssue: "Temporary failure",
      }),
    ).toBe(true);

    // Register a finishing resumable CLI turn while the lone row is failed (held alone),
    // so sessionCliWaitReasons is unset when Try-again runs.
    cli.register({
      runId: "cli-finishing-retry",
      sessionKey: chatA,
      provider: "claude-cli",
      queueKey: "claude-cli",
      started: true,
      supportsResume: true,
      savedSessionId: "sid-finishing-retry",
      stopForOperator: () => false,
    });
    expect(service.getComposerQueueSnapshot(chatA).cliWaitReason).toBeUndefined();

    snapshots.length = 0;
    const retried = service.resumeComposerQueue({ sessionKey: chatA, idempotencyKey: "failed-try-again-1" });
    expect(retried.queue.cliWaitReason).toBe("after_reply");
    expect(retried.queue.items[0]).toMatchObject({
      idempotencyKey: "failed-try-again-1",
      state: "queued",
      waitReason: "after_reply",
    });
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.cliWaitReason).toBe("after_reply");
    expect(snapshots[0]?.items[0]?.waitReason).toBe("after_reply");

    // A second Try-again for the same key is a no-op (retried: false) and must still carry the wait reason.
    const repeat = service.resumeComposerQueue({ sessionKey: chatA, idempotencyKey: "failed-try-again-1" });
    expect(repeat.queue.cliWaitReason).toBe("after_reply");
    expect(repeat.queue.items[0]?.waitReason).toBe("after_reply");

    await service.drainNow();
    expect(runTurns).toEqual([]);

    cli.unregister("cli-finishing-retry");
    await waitFor(() => runTurns.length === 1);
    expect(runTurns[0]?.text).toBe("Retry while finishing CLI turn runs");
    expect(service.getComposerQueueSnapshot(chatA).cliWaitReason).toBeUndefined();
  });
});
