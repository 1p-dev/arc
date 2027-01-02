import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CURRENT_SESSION_VERSION } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAgentEventHandler,
  createChatRunState,
  createSessionEventSubscriberRegistry,
  createToolEventRecipientRegistry,
} from "../../gateway/server-chat.js";
import {
  markAgentRunWorkWatched,
  noteAgentRunRefusedBeforeWork,
  readAgentRunRefusedBeforeWork,
  resetAgentRunWorkListenersForTest,
} from "../../infra/agent-run-work.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import {
  invalidateSessionTranscriptMutation,
  onSessionTranscriptMutation,
  type SessionTranscriptMutation,
} from "../../sessions/transcript-mutations.js";
import { INBOUND_CONTEXT_CUSTOM_TYPE } from "../../sessions/transcript-records.js";
import { injectAttemptInboundSystemContext } from "../pi-embedded-runner/run/attempt-prompt-isolation.js";
import { acquireSessionWriteLock } from "../session-write-lock.js";
import {
  isImmediateProviderRefusal,
  OUTAGE_RETRY_WINDOW_MS,
  reclaimRefused,
  SessionInputTurnFailedError,
  tryTailTruncateRefusedTurn,
} from "./outage-retry.js";
import { createSessionInputDeliveryService } from "./service.js";
import {
  countSessionInputQueueRows,
  countWaitingSessionInputsForSession,
  createSessionInputQueueStore,
  hasQueuedSessionInput,
  readSessionCooldownWait,
  takeQueuedUserInputsForSession,
} from "./store.js";
import type { QueueSnapshot } from "./types.js";
import type { PersistedUserMessage } from "./user-message-persisted.js";

vi.mock("../../sessions/transcript-mutations.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../sessions/transcript-mutations.js")>();
  return {
    ...actual,
    invalidateSessionTranscriptMutation: vi.fn(actual.invalidateSessionTranscriptMutation),
  };
});

vi.mock("../session-write-lock.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../session-write-lock.js")>();
  return {
    ...actual,
    acquireSessionWriteLock: vi.fn(actual.acquireSessionWriteLock),
  };
});

const SESSION = "agent:worker:chat:outage-refused-unit";
const T0 = 1_700_000_000_000;

const tempDirs: string[] = [];
const openDbs: Array<InstanceType<ReturnType<typeof requireNodeSqlite>["DatabaseSync"]>> = [];
const services: Array<ReturnType<typeof createSessionInputDeliveryService>> = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "outage-refused-unit-"));
  tempDirs.push(dir);
  return dir;
}

function makeDb() {
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  migratePlayerOneDb(db);
  openDbs.push(db);
  return db;
}

function writeTranscript(
  dir: string,
  name: string,
  entries: Array<Record<string, unknown>>,
  trailingNewline = true,
): string {
  const filePath = path.join(dir, name);
  const header = {
    type: "session",
    version: CURRENT_SESSION_VERSION,
    id: "sid-unit",
    timestamp: "2026-01-01T00:00:00.000Z",
  };
  const lines = [header, ...entries].map((entry) => JSON.stringify(entry)).join("\n");
  fs.writeFileSync(filePath, trailingNewline ? `${lines}\n` : lines, "utf8");
  return filePath;
}

afterEach(() => {
  for (const svc of services.splice(0)) {
    svc.stop();
  }
  for (const db of openDbs.splice(0)) {
    db.close();
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
  resetAgentRunWorkListenersForTest();
});

describe("isImmediateProviderRefusal", () => {
  it("accepts immediate provider refusals and 502/503 only", () => {
    expect(isImmediateProviderRefusal("rate_limit", "429 Too Many Requests", 429)).toBe(true);
    expect(isImmediateProviderRefusal("overloaded", "529 Overloaded")).toBe(true);
    expect(isImmediateProviderRefusal("auth", "403 Forbidden")).toBe(true);
    expect(isImmediateProviderRefusal("auth_permanent", "403 Plan does not support model")).toBe(true);
    expect(isImmediateProviderRefusal("no_usable_account")).toBe(true);
    expect(isImmediateProviderRefusal("model_unavailable_on_account")).toBe(true);
    expect(isImmediateProviderRefusal("timeout", "503 Service Unavailable")).toBe(true);
    expect(isImmediateProviderRefusal("timeout", "502 Bad Gateway")).toBe(true);
    expect(isImmediateProviderRefusal("timeout", "gateway error", 503)).toBe(true);
  });

  it("rejects ambiguous timeouts, unknown, and message-level refusals", () => {
    expect(isImmediateProviderRefusal("timeout", "408 Request Timeout", 408)).toBe(false);
    expect(isImmediateProviderRefusal("timeout", "504 Gateway Timeout", 504)).toBe(false);
    expect(isImmediateProviderRefusal("timeout", "LLM request timed out.")).toBe(false);
    expect(isImmediateProviderRefusal("timeout", "read ECONNRESET")).toBe(false);
    expect(isImmediateProviderRefusal("unknown", "unexpected error")).toBe(false);
    expect(isImmediateProviderRefusal("format", "message too long")).toBe(false);
    expect(isImmediateProviderRefusal("context_overflow", "prompt too long")).toBe(false);
    expect(isImmediateProviderRefusal("billing", "insufficient credits")).toBe(false);
    expect(isImmediateProviderRefusal(null)).toBe(false);
    expect(isImmediateProviderRefusal(undefined)).toBe(false);
  });
});

describe("tryTailTruncateRefusedTurn", () => {
  it("cuts the refused turn, its preceding request_context, and empty same-run rows while preserving prior history", () => {
    const dir = makeTempDir();
    const priorEntries: Array<Record<string, unknown>> = [
      {
        type: "message",
        id: "e0",
        parentId: null,
        message: { role: "user", content: "earlier question", idempotencyKey: "msg-0" },
      },
      {
        type: "message",
        id: "e0-a",
        parentId: "e0",
        message: { role: "assistant", content: [{ type: "text", text: "earlier answer" }], stopReason: "stop" },
      },
    ];
    const file = writeTranscript(dir, "cut.jsonl", [
      ...priorEntries,
      {
        type: "custom_message",
        id: "ctx-1",
        parentId: "e0-a",
        customType: INBOUND_CONTEXT_CUSTOM_TYPE,
        content: "context",
        display: false,
        details: { source: "request_context" },
      },
      {
        type: "message",
        id: "e1",
        parentId: "ctx-1",
        message: { role: "user", content: "refused question", idempotencyKey: "msg-1" },
      },
      {
        type: "message",
        id: "e2",
        parentId: "e1",
        message: {
          role: "user",
          content: "[system] guidance",
          idempotencyKey: "msg-1:team-chat-guidance",
          playerOneSystem: { type: "team-chat-guidance", severity: "info" },
        },
      },
      { type: "model_change", id: "e3", parentId: "e2", provider: "openai", modelId: "gpt-5.4" },
      {
        type: "custom",
        id: "e3-snap",
        parentId: "e3",
        customType: "model-snapshot",
        data: { provider: "openai", modelId: "gpt-5.4" },
      },
      {
        type: "custom",
        id: "e3-tsnap",
        parentId: "e3-snap",
        customType: "thinking-snapshot",
        data: { thinkingLevel: "medium" },
      },
      {
        type: "custom_message",
        id: "e3-time",
        parentId: "e3-tsnap",
        customType: "player-one.reply_time_context",
        content: "[time]",
        display: false,
      },
      {
        type: "message",
        id: "e3-ctx",
        parentId: "e3-time",
        message: {
          role: "user",
          content: "turn context",
          playerOneSystem: { type: "agent-turn-context", severity: "info" },
        },
      },
      {
        type: "message",
        id: "e3-pin",
        parentId: "e3-ctx",
        message: {
          role: "user",
          content: "pinned files",
          playerOneSystem: { type: "pinned-files", severity: "info" },
        },
      },
      {
        type: "message",
        id: "e3-wait",
        parentId: "e3-pin",
        message: {
          role: "user",
          content: "provider resting",
          idempotencyKey: "run-cut-1:provider-wait",
          playerOneSystem: { type: "usage-notice", severity: "info", data: { runId: "run-cut-1" } },
        },
      },
      {
        type: "message",
        id: "e4",
        parentId: "e3-wait",
        message: {
          role: "user",
          content: "switched model",
          playerOneSystem: { type: "model-fallback", severity: "info", data: { runId: "run-cut-1" } },
        },
      },
      {
        type: "message",
        id: "e5",
        parentId: "e4",
        message: { role: "assistant", content: [], stopReason: "error", errorMessage: "503 Service Unavailable" },
      },
    ]);

    const mutations: SessionTranscriptMutation[] = [];
    const unsubscribe = onSessionTranscriptMutation((event) => {
      mutations.push(event);
    });
    try {
      expect(tryTailTruncateRefusedTurn(file, "msg-1", "run-cut-1")).toBe(true);
    } finally {
      unsubscribe();
    }

    const remaining = fs
      .readFileSync(file, "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as { type?: string; id?: string });
    expect(remaining.map((r) => (r.type === "session" ? "session" : (r.id ?? r.type)))).toEqual([
      "session",
      "e0",
      "e0-a",
    ]);
    expect(mutations.some((m) => m.kind === "invalidate" && m.reason === "truncate")).toBe(true);
  });

  it("leaves the file untouched when another message, real reply, tool call, thinking block, compaction, or other run followed", () => {
    const dir = makeTempDir();
    const cases: Array<{ name: string; tail: Record<string, unknown> }> = [
      {
        name: "newer-user",
        tail: {
          type: "message",
          id: "e2",
          parentId: "e1",
          message: { role: "user", content: "follow-up from another sender", idempotencyKey: "msg-2" },
        },
      },
      {
        name: "assistant-text",
        tail: {
          type: "message",
          id: "e2",
          parentId: "e1",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "partial words" }],
            stopReason: "error",
            errorMessage: "503",
          },
        },
      },
      {
        name: "assistant-tool",
        tail: {
          type: "message",
          id: "e2",
          parentId: "e1",
          message: {
            role: "assistant",
            content: [{ type: "toolCall", id: "tc-1", name: "read", arguments: {} }],
            stopReason: "error",
            errorMessage: "503",
          },
        },
      },
      {
        name: "assistant-thinking-signature-only",
        tail: {
          type: "message",
          id: "e2",
          parentId: "e1",
          message: {
            role: "assistant",
            content: [{ type: "thinking", thinking: "" }],
            stopReason: "error",
            errorMessage: "503",
          },
        },
      },
      {
        name: "compaction",
        tail: { type: "compaction", id: "c1", parentId: "e1", firstKeptEntryId: "e1", summary: "sum" },
      },
      {
        name: "other-run-fallback",
        tail: {
          type: "message",
          id: "e2",
          parentId: "e1",
          message: {
            role: "user",
            content: "switched model",
            playerOneSystem: { type: "model-fallback", severity: "info", data: { runId: "other-run" } },
          },
        },
      },
    ];

    for (const c of cases) {
      const file = writeTranscript(dir, `${c.name}.jsonl`, [
        {
          type: "message",
          id: "e1",
          parentId: null,
          message: { role: "user", content: "first", idempotencyKey: "msg-1" },
        },
        c.tail,
      ]);
      const before = fs.readFileSync(file, "utf8");
      expect(tryTailTruncateRefusedTurn(file, "msg-1", "run-1"), c.name).toBe(false);
      expect(fs.readFileSync(file, "utf8"), c.name).toBe(before);
    }
  });

  it("aborts untouched on missing, empty, or half-written transcripts", () => {
    const dir = makeTempDir();
    expect(tryTailTruncateRefusedTurn(path.join(dir, "missing.jsonl"), "msg-1", "run-1")).toBe(false);

    const empty = path.join(dir, "empty.jsonl");
    fs.writeFileSync(empty, "", "utf8");
    expect(tryTailTruncateRefusedTurn(empty, "msg-1", "run-1")).toBe(false);

    const halfWritten = writeTranscript(
      dir,
      "partial.jsonl",
      [
        {
          type: "message",
          id: "e1",
          parentId: null,
          message: { role: "user", content: "hi", idempotencyKey: "msg-1" },
        },
      ],
      false,
    );
    const before = fs.readFileSync(halfWritten, "utf8");
    expect(tryTailTruncateRefusedTurn(halfWritten, "msg-1", "run-1")).toBe(false);
    expect(fs.readFileSync(halfWritten, "utf8")).toBe(before);
  });

  it("refuses to cut when the row before the cut is not the message's parent (abandoned branch after rewind)", () => {
    const dir = makeTempDir();
    // Rewound to e1, leaving e2-abandoned as the previous physical line before e3 (whose parentId is e1).
    const rewoundBranch = writeTranscript(dir, "rewound-branch.jsonl", [
      { type: "message", id: "e1", parentId: null, message: { role: "user", content: "base", idempotencyKey: "m0" } },
      {
        type: "message",
        id: "e2-abandoned",
        parentId: "e1",
        message: { role: "user", content: "abandoned branch", idempotencyKey: "m-old" },
      },
      {
        type: "message",
        id: "e3",
        parentId: "e1",
        message: { role: "user", content: "new branch", idempotencyKey: "m-new" },
      },
    ]);
    const beforeBranch = fs.readFileSync(rewoundBranch, "utf8");
    expect(tryTailTruncateRefusedTurn(rewoundBranch, "m-new", "run-1")).toBe(false);
    expect(fs.readFileSync(rewoundBranch, "utf8")).toBe(beforeBranch);

    // Rewound to root (parentId: null) while an abandoned root entry sits immediately before it.
    const rewoundRoot = writeTranscript(dir, "rewound-root.jsonl", [
      {
        type: "message",
        id: "e1-abandoned",
        parentId: null,
        message: { role: "user", content: "old root", idempotencyKey: "m-old-root" },
      },
      {
        type: "message",
        id: "e2-new-root",
        parentId: null,
        message: { role: "user", content: "new root", idempotencyKey: "m-new-root" },
      },
    ]);
    const beforeRoot = fs.readFileSync(rewoundRoot, "utf8");
    expect(tryTailTruncateRefusedTurn(rewoundRoot, "m-new-root", "run-1")).toBe(false);
    expect(fs.readFileSync(rewoundRoot, "utf8")).toBe(beforeRoot);
  });

  it("grows the tail window past 256 KB (up to 4 MB) to cut a large image message cleanly", () => {
    const dir = makeTempDir();
    const bigPayload = "A".repeat(320_000);
    const file = writeTranscript(dir, "large-image.jsonl", [
      { type: "message", id: "e0", parentId: null, message: { role: "user", content: "prior", idempotencyKey: "m0" } },
      {
        type: "message",
        id: "e1",
        parentId: "e0",
        message: { role: "user", content: bigPayload, idempotencyKey: "m-big" },
      },
      {
        type: "message",
        id: "e2",
        parentId: "e1",
        message: { role: "assistant", content: [], stopReason: "error", errorMessage: "503 Service Unavailable" },
      },
    ]);
    expect(tryTailTruncateRefusedTurn(file, "m-big", "run-big")).toBe(true);
    const remaining = fs
      .readFileSync(file, "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as { id?: string; type?: string });
    expect(remaining.map((r) => (r.type === "session" ? "session" : (r.id ?? r.type)))).toEqual(["session", "e0"]);
  });

  it("still returns true once ftruncateSync ran even if post-truncate invalidation throws, and reclaimRefused catches lock errors", async () => {
    const dir = makeTempDir();
    const file = writeTranscript(dir, "post-trunc.jsonl", [
      { type: "message", id: "e1", parentId: null, message: { role: "user", content: "hi", idempotencyKey: "m1" } },
    ]);
    vi.mocked(invalidateSessionTranscriptMutation).mockImplementationOnce(() => {
      throw new Error("boom after truncate");
    });
    expect(tryTailTruncateRefusedTurn(file, "m1", "run-post")).toBe(true);
    expect(fs.readFileSync(file, "utf8").trimEnd().split("\n")).toHaveLength(1);

    vi.mocked(acquireSessionWriteLock).mockRejectedValueOnce(new Error("lock timeout"));
    await expect(reclaimRefused(file, SESSION, "worker", "m1", "run-lock-err", "overloaded")).resolves.toBe(false);
  });
});

describe("injectAttemptInboundSystemContext retry deduplication", () => {
  it("skips re-appending identical request_context when system-events sit on the tail after a refused try", async () => {
    const sendCustomMessage = vi.fn(async () => undefined);
    const branch: Array<Record<string, unknown>> = [
      {
        type: "custom_message",
        customType: INBOUND_CONTEXT_CUSTOM_TYPE,
        content: "Current context block",
        details: { source: "request_context" },
      },
      {
        type: "message",
        message: { role: "user", content: "system event", playerOneSystem: { type: "system-events" } },
      },
    ];
    const injectedDup = await injectAttemptInboundSystemContext({
      agentId: "worker",
      inboundSystemContext: "Current context block",
      resumeFailedTurn: false,
      session: { sessionManager: { getBranch: () => branch }, sendCustomMessage },
    });
    expect(injectedDup).toBe(false);
    expect(sendCustomMessage).not.toHaveBeenCalled();

    // After a real assistant turn, the same context block is injected again for the next turn.
    branch.push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } });
    const injectedFresh = await injectAttemptInboundSystemContext({
      agentId: "worker",
      inboundSystemContext: "Current context block",
      resumeFailedTurn: false,
      session: { sessionManager: { getBranch: () => branch }, sendCustomMessage },
    });
    expect(injectedFresh).toBe(true);
    expect(sendCustomMessage).toHaveBeenCalledTimes(1);
  });
});

describe("agent-run-work refusal channel", () => {
  it("records only for watched runs, poisons permanently on non-refusal, and forgets on watch release", () => {
    expect(noteAgentRunRefusedBeforeWork("unwatched-run", "rate_limit")).toBe(false);
    expect(readAgentRunRefusedBeforeWork("unwatched-run")).toBeUndefined();

    const release = markAgentRunWorkWatched("run-watched");
    expect(noteAgentRunRefusedBeforeWork("run-watched", "timeout")).toBe(true);
    expect(readAgentRunRefusedBeforeWork("run-watched")).toEqual({ reason: "timeout", held: false });

    expect(noteAgentRunRefusedBeforeWork("run-watched", null)).toBe(false);
    expect(readAgentRunRefusedBeforeWork("run-watched")).toBeUndefined();
    expect(noteAgentRunRefusedBeforeWork("run-watched", "rate_limit", true)).toBe(false);
    expect(readAgentRunRefusedBeforeWork("run-watched")).toBeUndefined();

    release();
    expect(readAgentRunRefusedBeforeWork("run-watched")).toBeUndefined();
  });
});

describe("composer queue chip restoration on refused outage retry", () => {
  it("brings back a composer chip that already entered the chat when the refused turn is rolled back to the queue", async () => {
    const db = makeDb();
    const store = createSessionInputQueueStore(db);
    let clock = T0;
    const snapshots: QueueSnapshot[] = [];
    let notifyPersisted: ((message: PersistedUserMessage) => void) | undefined;

    const service = createSessionInputDeliveryService({
      store,
      hasPersisted: vi.fn(() => false),
      trySteer: vi.fn(() => false),
      subscribeUserMessagePersisted: (listener) => {
        notifyPersisted = listener;
        return () => {
          notifyPersisted = undefined;
        };
      },
      onComposerQueueSnapshot: (snapshot) => {
        snapshots.push(snapshot);
      },
      runTurn: vi.fn(async (item) => {
        // First, the message enters the chat (chip disappears while running).
        notifyPersisted?.({
          sessionKey: item.sessionKey,
          clientMessageId: item.idempotencyKey,
        });
        await Promise.resolve();
        // Then the provider refuses and the turn is tail-truncated back to the queue.
        throw new SessionInputTurnFailedError("503 Service Unavailable", "overloaded");
      }),
      appendFailureNotice: vi.fn(async () => {}),
      notifySender: vi.fn(async () => {}),
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      now: () => clock,
      leaseMs: 5_000,
      pollMs: 60_000,
      retryDelayMs: () => 1_000,
    });
    services.push(service);
    service.start();

    const enq = store.enqueueComposerMessage({
      delivery: {
        sessionKey: SESSION,
        idempotencyKey: "chat-chip-return",
        input: {
          kind: "user",
          text: "return me to the chip list on 503",
          inputProvenance: { kind: "external_user", sourceChannel: "webchat" },
        },
      },
      steerMode: "defer",
      composerAuthor: { ownerAuthority: true },
      now: clock,
    });
    expect(enq.status).toBe("queued");

    await service.drainNow();
    await service.waitForIdle();

    // While running it hid as "entered", then fail() restored it as a visible queued chip + outage waiting line.
    expect(snapshots.some((s) => s.items.length === 0)).toBe(true);
    const latest = snapshots.at(-1);
    expect(latest?.items).toHaveLength(1);
    expect(latest?.items[0]?.idempotencyKey).toBe("chat-chip-return");
    expect(latest?.items[0]?.state).toBe("queued");
    expect(readSessionCooldownWait(db, SESSION, clock)?.outage).toBe(true);

    // After 24h window expires (and ordinary 3 attempts are spent), the composer item moves to failed/held once.
    clock = T0 + OUTAGE_RETRY_WINDOW_MS + 60_000;
    await service.drainNow();
    await service.waitForIdle();
    clock += 30_000;
    await service.drainNow();
    await service.waitForIdle();
    const afterGiveUp = service.getComposerQueueSnapshot(SESSION);
    expect(afterGiveUp.paused).toBe(false);
    expect(afterGiveUp.items[0]?.state).toBe("failed");
  });
});

describe("give-up write failure keeps user text without blocking the session queue", () => {
  it("tells sender once at first give-up, delivers later rows immediately, retries at 5 min (not 1 s), and expires after 3 days", async () => {
    const db = makeDb();
    const store = createSessionInputQueueStore(db);
    let clock = T0;
    const delivered: string[] = [];
    const notices: Array<{ key: string; attempts: number; finalDrop?: boolean }> = [];
    const senderNotified: Array<{ key: string; attempts: number }> = [];
    let failNoticeCount = 1;
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };

    const service = createSessionInputDeliveryService({
      store,
      hasPersisted: vi.fn(() => false),
      trySteer: vi.fn(() => false),
      runTurn: vi.fn(async (item) => {
        if (item.idempotencyKey.startsWith("msg-giveup-")) {
          throw new Error("provider refused");
        }
        delivered.push(item.idempotencyKey);
      }),
      appendFailureNotice: vi.fn(async (item, attempts, opts) => {
        if (failNoticeCount > 0) {
          failNoticeCount -= 1;
          throw new Error("disk busy during failure notice");
        }
        notices.push({ key: item.idempotencyKey, attempts, finalDrop: opts?.finalDrop });
      }),
      notifySender: vi.fn(async (item, attempts) => {
        senderNotified.push({ key: item.idempotencyKey, attempts });
      }),
      logger,
      now: () => clock,
      maxAttempts: 3,
      leaseMs: 5_000,
      pollMs: 60_000,
      retryDelayMs: () => 1_000,
    });
    services.push(service);
    service.start();

    store.enqueue(
      {
        sessionKey: SESSION,
        idempotencyKey: "msg-giveup-fail-once",
        input: { kind: "user", text: "Keep my words safe" },
      },
      { now: clock },
    );
    store.enqueue(
      {
        sessionKey: SESSION,
        idempotencyKey: "msg-behind-giveup",
        input: { kind: "user", text: "Do not block me" },
      },
      { now: clock + 1 },
    );

    // Exhaust the 3 ordinary attempts on msg 1; first appendFailureNotice throws -> parked non-blocking.
    for (let i = 0; i < 3; i += 1) {
      await service.drainNow();
      await service.waitForIdle();
      clock += 1_500;
    }

    // Sender heard it AT ONCE on first give-up, msg 2 behind it WAS delivered, and parked row stays out of queue counts.
    expect(delivered).toEqual(["msg-behind-giveup"]);
    expect(
      store.deliveryStatus({ sessionKey: SESSION, idempotencyKey: "msg-behind-giveup" }, { now: clock }).status,
    ).toBe("processed");
    expect(
      store.deliveryStatus({ sessionKey: SESSION, idempotencyKey: "msg-giveup-fail-once" }, { now: clock }).status,
    ).toBe("queued");
    expect(senderNotified).toEqual([{ key: "msg-giveup-fail-once", attempts: 3 }]);
    expect(notices).toEqual([]);
    expect(hasQueuedSessionInput(db, SESSION)).toBe(false);
    expect(store.countQueued(SESSION)).toBe(0);
    expect(countSessionInputQueueRows(db, SESSION)).toBe(0);
    expect(countWaitingSessionInputsForSession(db, SESSION, { runStartedAt: T0, now: clock })).toBe(0);
    expect(
      takeQueuedUserInputsForSession(db, SESSION, { canTake: () => true, onTaken: vi.fn(), now: clock }).dropped,
    ).toBe(0);

    // After 1 second (even 60 seconds), NOT retried yet (fixed 5-minute retry delay).
    clock += 60_000;
    await service.drainNow();
    await service.waitForIdle();
    expect(notices).toEqual([]);

    // After 5 minutes, retry runs -> succeeds, does NOT tell sender a second time, drops row.
    clock += 4 * 60_000 + 5_000;
    await service.drainNow();
    await service.waitForIdle();
    expect(notices).toEqual([{ key: "msg-giveup-fail-once", attempts: 3, finalDrop: undefined }]);
    expect(senderNotified).toEqual([{ key: "msg-giveup-fail-once", attempts: 3 }]);
    expect(
      store.deliveryStatus({ sessionKey: SESSION, idempotencyKey: "msg-giveup-fail-once" }, { now: clock }).status,
    ).toBe("dropped");

    // A chat that can never be written to: retried at 5 min (not 1 s), sender told once, dropped after 3 days with finalDrop.
    service.stop();
    failNoticeCount = 999;
    const seenFinalDrops: Array<boolean | undefined> = [];
    const createdAt = clock;
    const unwriteableKey = "msg-giveup-unwriteable";
    store.enqueue(
      {
        sessionKey: SESSION,
        idempotencyKey: unwriteableKey,
        input: { kind: "user", text: "Unwriteable target" },
      },
      { now: createdAt },
    );
    const noticeMock = vi.fn(async (_item, _attempts, opts?: { finalDrop?: boolean }) => {
      seenFinalDrops.push(opts?.finalDrop);
      throw new Error("session gone forever");
    });
    const service2 = createSessionInputDeliveryService({
      store,
      hasPersisted: vi.fn(() => false),
      trySteer: vi.fn(() => false),
      runTurn: vi.fn(async () => {
        throw new Error("provider refused");
      }),
      appendFailureNotice: noticeMock,
      notifySender: vi.fn(async (item, attempts) => {
        senderNotified.push({ key: item.idempotencyKey, attempts });
      }),
      logger,
      now: () => clock,
      maxAttempts: 3,
      leaseMs: 5_000,
      pollMs: 60_000,
      retryDelayMs: () => 1_000,
    });
    services.push(service2);
    service2.start();

    for (let i = 0; i < 3; i += 1) {
      await service2.drainNow();
      await service2.waitForIdle();
      clock += 1_500;
    }
    expect(noticeMock).toHaveBeenCalledTimes(1);
    expect(senderNotified.filter((s) => s.key === unwriteableKey)).toHaveLength(1);

    // Not retried after 1 second.
    clock += 1_500;
    await service2.drainNow();
    await service2.waitForIdle();
    expect(noticeMock).toHaveBeenCalledTimes(1);

    // Retried at 5 minutes, still parked, sender NOT notified again.
    clock += 5 * 60_000;
    await service2.drainNow();
    await service2.waitForIdle();
    expect(noticeMock).toHaveBeenCalledTimes(2);
    expect(senderNotified.filter((s) => s.key === unwriteableKey)).toHaveLength(1);
    expect(store.deliveryStatus({ sessionKey: SESSION, idempotencyKey: unwriteableKey }, { now: clock }).status).toBe(
      "queued",
    );

    // Past 3 days: one last try with finalDrop=true, final warning logged, dropped for good.
    clock = createdAt + 3 * 24 * 60 * 60_000 + 60_000;
    await service2.drainNow();
    await service2.waitForIdle();
    expect(noticeMock).toHaveBeenCalledTimes(3);
    expect(seenFinalDrops.at(-1)).toBe(true);
    expect(senderNotified.filter((s) => s.key === unwriteableKey)).toHaveLength(1);
    expect(store.deliveryStatus({ sessionKey: SESSION, idempotencyKey: unwriteableKey }, { now: clock }).status).toBe(
      "dropped",
    );
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("give-up expired after 3d"));
  });
});

describe("server-chat suppression while held and outsider visibility", () => {
  it("suppresses live error, durable card, raw agent error broadcast/node-send, and team-chat failure while held", () => {
    const broadcast = vi.fn();
    const nodeSendToSession = vi.fn();
    const onTeamChatTerminalFailure = vi.fn();
    const chatRunState = createChatRunState();
    const handler = createAgentEventHandler({
      broadcast,
      broadcastToConnIds: vi.fn(),
      nodeSendToSession,
      agentRunSeq: new Map(),
      chatRunState,
      resolveSessionKeyForRun: () => SESSION,
      clearAgentRunContext: vi.fn(),
      toolEventRecipients: createToolEventRecipientRegistry(),
      sessionEventSubscribers: createSessionEventSubscriberRegistry(),
      onTeamChatTerminalFailure,
    });

    // Held outage refusal: chat receives final (no error/card), NO raw agent lifecycle:error broadcast or node send.
    const release = markAgentRunWorkWatched("run-held");
    noteAgentRunRefusedBeforeWork("run-held", "overloaded", true);
    chatRunState.registry.add("run-held", { sessionKey: SESSION, clientRunId: "client-held" });
    handler({
      runId: "run-held",
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      data: { phase: "error", error: "403 Plan does not support model" },
    });
    release();

    const heldChatFrame = broadcast.mock.calls.find(([evt]) => evt === "chat")?.[1] as Record<string, unknown>;
    expect(heldChatFrame?.state).toBe("final");
    expect(heldChatFrame?.errorMessage).toBeUndefined();
    expect(broadcast.mock.calls.filter(([evt]) => evt === "agent")).toEqual([]);
    expect(nodeSendToSession.mock.calls.filter(([, evt]) => evt === "agent")).toEqual([]);
    expect(onTeamChatTerminalFailure).not.toHaveBeenCalled();

    // Condition 7: no broadcast or node event carries failoverReason or raw error text.
    for (const [, payload] of broadcast.mock.calls) {
      expect(JSON.stringify(payload)).not.toContain("failoverReason");
      expect(JSON.stringify(payload)).not.toContain("Plan does not support");
    }
    for (const [, , payload] of nodeSendToSession.mock.calls) {
      expect(JSON.stringify(payload)).not.toContain("failoverReason");
      expect(JSON.stringify(payload)).not.toContain("Plan does not support");
    }

    // Plain message in an idle chat (not held): still emits chat error, agent error, and terminal failure hook.
    broadcast.mockClear();
    chatRunState.registry.add("run-plain", { sessionKey: SESSION, clientRunId: "client-plain" });
    handler({
      runId: "run-plain",
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      data: { phase: "error", error: "503 Service Unavailable" },
    });
    const plainChatFrame = broadcast.mock.calls.find(([evt]) => evt === "chat")?.[1] as Record<string, unknown>;
    expect(plainChatFrame?.state).toBe("error");
    expect(broadcast.mock.calls.filter(([evt]) => evt === "agent")).toHaveLength(1);
    expect(onTeamChatTerminalFailure).toHaveBeenCalledTimes(1);
  });
});

describe("tryTailTruncateRefusedTurn typed-system-entry and prompt-error rules", () => {
  it("cuts past stamped model-fallback/agent-turn-context/pinned-files and same-run prompt-error, but stops on unknown typed rows or other-run prompt-error", () => {
    const dir = makeTempDir();

    // 1. Stamped clientMessageId on model-fallback, agent-turn-context, pinned-files + same-run player-one:prompt-error -> cuts all the way to the real user row.
    const stampedFile = writeTranscript(dir, "stamped-system-rows.jsonl", [
      { type: "message", id: "e0", parentId: null, message: { role: "assistant", content: "earlier" } },
      {
        type: "custom_message",
        id: "ctx-1",
        parentId: "e0",
        customType: INBOUND_CONTEXT_CUSTOM_TYPE,
        details: { source: "request_context" },
      },
      {
        type: "message",
        id: "u-real",
        parentId: "ctx-1",
        message: { role: "user", content: "hello", clientMessageId: "msg-stamped" },
      },
      {
        type: "message",
        id: "ctx-turn",
        parentId: "u-real",
        message: {
          role: "user",
          content: "turn context",
          clientMessageId: "msg-stamped",
          provenance: { kind: "internal_system" },
          playerOneSystem: { type: "agent-turn-context", severity: "info", forwardToModel: true },
        },
      },
      {
        type: "message",
        id: "pins-1",
        parentId: "ctx-turn",
        message: {
          role: "user",
          content: "pins",
          clientMessageId: "msg-stamped",
          provenance: { kind: "internal_system" },
          playerOneSystem: { type: "pinned-files", severity: "info", forwardToModel: true },
        },
      },
      {
        type: "message",
        id: "a-fail-1",
        parentId: "pins-1",
        message: { role: "assistant", content: [], stopReason: "error", errorMessage: "503" },
      },
      { type: "custom", id: "snap-2", parentId: "a-fail-1", customType: "model-snapshot", data: { provider: "p1b" } },
      {
        type: "message",
        id: "fb-2",
        parentId: "snap-2",
        message: {
          role: "user",
          content: "Fallen back to p1b",
          idempotencyKey: "run-stamped:model-fallback",
          clientMessageId: "msg-stamped",
          provenance: { kind: "internal_system" },
          playerOneSystem: {
            type: "model-fallback",
            severity: "warn",
            forwardToModel: true,
            data: { runId: "run-stamped" },
          },
        },
      },
      {
        type: "custom",
        id: "pe-2",
        parentId: "fb-2",
        customType: "player-one:prompt-error",
        data: { runId: "run-stamped", error: "503" },
      },
    ]);
    expect(tryTailTruncateRefusedTurn(stampedFile, "msg-stamped", "run-stamped")).toBe(true);
    const remainingIds = fs
      .readFileSync(stampedFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { id?: string }).id);
    expect(remainingIds).toEqual(["sid-unit", "e0"]);

    // 2. Unknown typed system entry stamped with clientMessageId stops the cut untouched.
    const unknownTypedFile = writeTranscript(dir, "unknown-typed.jsonl", [
      { type: "message", id: "e0", parentId: null, message: { role: "assistant", content: "earlier" } },
      {
        type: "message",
        id: "u-real",
        parentId: "e0",
        message: { role: "user", content: "hello", clientMessageId: "msg-unk" },
      },
      {
        type: "message",
        id: "sys-unknown",
        parentId: "u-real",
        message: {
          role: "user",
          content: "some typed notice",
          clientMessageId: "msg-unk",
          provenance: { kind: "internal_system" },
          playerOneSystem: { type: "system-notice", severity: "info", forwardToModel: true },
        },
      },
    ]);
    const unknownBefore = fs.readFileSync(unknownTypedFile);
    expect(tryTailTruncateRefusedTurn(unknownTypedFile, "msg-unk", "run-unk")).toBe(false);
    expect(fs.readFileSync(unknownTypedFile).equals(unknownBefore)).toBe(true);

    // 3. player-one:prompt-error from a DIFFERENT runId stops the cut untouched.
    const otherPromptErrFile = writeTranscript(dir, "other-prompt-err.jsonl", [
      { type: "message", id: "e0", parentId: null, message: { role: "assistant", content: "earlier" } },
      {
        type: "message",
        id: "u-real",
        parentId: "e0",
        message: { role: "user", content: "hello", clientMessageId: "msg-pe" },
      },
      {
        type: "custom",
        id: "pe-other",
        parentId: "u-real",
        customType: "player-one:prompt-error",
        data: { runId: "run-other", error: "503" },
      },
    ]);
    const peBefore = fs.readFileSync(otherPromptErrFile);
    expect(tryTailTruncateRefusedTurn(otherPromptErrFile, "msg-pe", "run-mine")).toBe(false);
    expect(fs.readFileSync(otherPromptErrFile).equals(peBefore)).toBe(true);

    // 4. Queued inputSystemEntry whose own idempotencyKey === key is never treated as empty and IS cut as the turn's input.
    const queuedSysFile = writeTranscript(dir, "queued-sys-input.jsonl", [
      { type: "message", id: "e0", parentId: null, message: { role: "assistant", content: "earlier" } },
      {
        type: "message",
        id: "sys-input",
        parentId: "e0",
        message: {
          role: "user",
          content: "usage notice input",
          idempotencyKey: "sys-key-1",
          provenance: { kind: "internal_system" },
          playerOneSystem: { type: "usage-notice", severity: "info", forwardToModel: true, data: { runId: "run-sys" } },
        },
      },
      {
        type: "message",
        id: "a-fail",
        parentId: "sys-input",
        message: { role: "assistant", content: [], stopReason: "error", errorMessage: "503" },
      },
    ]);
    expect(tryTailTruncateRefusedTurn(queuedSysFile, "sys-key-1", "run-sys")).toBe(true);
    const sysRemainingIds = fs
      .readFileSync(queuedSysFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { id?: string }).id);
    expect(sysRemainingIds).toEqual(["sid-unit", "e0"]);
  });

  it("skips hasPersisted and retries when SessionInputTurnFailedError carries reclaimed=true", async () => {
    const db = makeDb();
    const store = createSessionInputQueueStore(db);
    let clock = T0;
    let tries = 0;
    let inPostFailure = false;
    const hasPersisted = vi.fn(() => inPostFailure);

    const service = createSessionInputDeliveryService({
      store,
      hasPersisted,
      trySteer: vi.fn(() => false),
      runTurn: vi.fn(async () => {
        tries += 1;
        if (tries === 1) {
          inPostFailure = true;
          throw new SessionInputTurnFailedError("503 Service Unavailable", "overloaded", undefined, undefined, true);
        }
      }),
      appendFailureNotice: vi.fn(async () => {}),
      notifySender: vi.fn(async () => {}),
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      now: () => clock,
      leaseMs: 5_000,
      pollMs: 60_000,
      retryDelayMs: () => 1_000,
    });
    services.push(service);
    service.start();

    store.enqueue(
      {
        sessionKey: SESSION,
        idempotencyKey: "reclaimed-skip-has-persisted",
        input: { kind: "user", text: "Retry even if read-back is uncovered" },
      },
      { now: clock },
    );

    await service.drainNow();
    await service.waitForIdle();

    expect(tries).toBe(1);
    // Only the pre-dispatch preflight check called hasPersisted; post-failure skipped it because reclaimed=true.
    expect(hasPersisted).toHaveBeenCalledTimes(1);
    expect(store.deliveryStatus({ sessionKey: SESSION, idempotencyKey: "reclaimed-skip-has-persisted" }).status).toBe(
      "queued",
    );

    inPostFailure = false;
    clock += 10_000;
    await service.drainNow();
    await service.waitForIdle();
    expect(tries).toBe(2);
    expect(store.deliveryStatus({ sessionKey: SESSION, idempotencyKey: "reclaimed-skip-has-persisted" }).status).toBe(
      "processed",
    );
  });
});
