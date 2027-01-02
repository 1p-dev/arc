import fs from "node:fs";
import path from "node:path";
import { CURRENT_SESSION_VERSION } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withTempHome } from "../../test/helpers/temp-home.js";
import "../cron/isolated-agent.mocks.js";
import { FailoverError } from "../agents/failover-error.js";
import { loadModelCatalog } from "../agents/model-catalog.js";
import * as modelSelectionModule from "../agents/model-selection.js";
import { resolveSessionLane } from "../agents/pi-embedded-runner/lanes.js";
import { runEmbeddedPiAgent } from "../agents/pi-embedded.js";
import { getProvider, setProvidersDbPathForTests, upsertProvider } from "../agents/providers/store.js";
import { flushRouterCaches } from "../agents/routing/router.js";
import { createSessionInputQueueStore } from "../agents/session-input/store.js";
import {
  resetModelFallbackFixture,
  seedRoutingDefaultChain,
} from "../agents/test-helpers/model-fallback-config-fixture.js";
import type { PlayerOneConfig } from "../config/config.js";
import * as configModule from "../config/config.js";
import { clearSessionStoreCacheForTest, SessionStore, type SessionEntry } from "../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { createEngramLaunchAdmission } from "../engram/admission.js";
import { claimNextEngram, enqueueEngram, importLegacyEngramSettings, prepareEngramLaunch } from "../engram/store.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import {
  markAgentRunWorkWatched,
  noteAgentRunRefusedBeforeWork,
  noteAgentRunWorkStarted,
  readAgentRunRefusedBeforeWork,
  resetAgentRunWorkListenersForTest,
} from "../infra/agent-run-work.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { enqueueCommandInLane } from "../process/command-queue.js";
import type { RuntimeEnv } from "../runtime.js";
import { agentCommand } from "./agent.js";
import * as deliveryModule from "./agent/delivery.js";

vi.mock("../agents/auth-profiles.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/auth-profiles.js")>();
  return {
    ...actual,
    ensureAuthProfileStore: vi.fn(() => ({ version: 1, profiles: {} })),
  };
});

vi.mock("../agents/workspace.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/workspace.js")>();
  return {
    ...actual,
    ensureAgentWorkspace: vi.fn(async ({ dir }: { dir: string }) => ({ dir })),
  };
});

vi.mock("../agents/command/session-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/command/session-store.js")>();
  return {
    ...actual,
    updateSessionStoreAfterAgentRun: vi.fn(async () => undefined),
  };
});

vi.mock("../agents/skills.js", () => ({
  buildWorkspaceSkillSnapshot: vi.fn(() => undefined),
}));

vi.mock("../agents/skills/refresh.js", () => ({
  getSkillsSnapshotVersion: vi.fn(() => 0),
}));

vi.mock("./agent/delivery.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./agent/delivery.js")>();
  return {
    ...actual,
    deliverAgentCommandResult: vi.fn(async () => undefined),
  };
});

const runtime: RuntimeEnv = {
  log: vi.fn(),
  error: vi.fn(),
  exit: vi.fn(() => {
    throw new Error("exit");
  }),
};

const SESSION_KEY = "agent:main:aa:outage-refused-cmd";
const PROVENANCE = {
  kind: "external_user" as const,
  sourceChannel: "webchat",
};

type EmbeddedCall = {
  runId?: string;
  provider?: string;
  model?: string;
  onRunStarted?: () => void;
  onTurnPersisted?: () => void;
};

function writeTranscript(sessionFile: string, entries: Array<Record<string, unknown>>) {
  const header = {
    type: "session",
    version: CURRENT_SESSION_VERSION,
    id: "sid-outage-cmd",
    timestamp: "2026-01-01T00:00:00.000Z",
  };
  const body = [header, ...entries].map((e) => JSON.stringify(e)).join("\n");
  fs.writeFileSync(sessionFile, `${body}\n`, "utf8");
}

function readTranscriptIds(sessionFile: string): string[] {
  return fs
    .readFileSync(sessionFile, "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => {
      const rec = JSON.parse(line) as { type?: string; id?: string };
      return rec.type === "session" ? "session" : (rec.id ?? rec.type ?? "");
    });
}

describe("agentCommand tail-truncates refused queued turns under the session write lock", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(runEmbeddedPiAgent).mockReset();
    resetAgentRunWorkListenersForTest();
    clearSessionStoreCacheForTest();
    vi.mocked(loadModelCatalog).mockResolvedValue([
      { provider: "openai", id: "gpt-6-sol", name: "GPT-6 Sol", contextWindow: 128_000 },
      { provider: "anthropic", id: "claude-opus-5-6", name: "Claude Opus 5.6", contextWindow: 200_000 },
    ]);
    vi.mocked(modelSelectionModule.isCliProvider).mockImplementation(() => false);
  });

  afterEach(() => {
    resetAgentRunWorkListenersForTest();
    resetModelFallbackFixture();
    closePlayerOneDb();
    closeSessionsDb();
    setPlayerOneDbPathForTests(null);
    setSessionsDbPathForTests(null);
    setProvidersDbPathForTests(null);
    flushRouterCaches();
    clearSessionStoreCacheForTest();
  });

  function seedEnv(home: string, models: string[] = ["openai/gpt-6-sol", "anthropic/claude-opus-5-6"]) {
    const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
    fs.mkdirSync(stateDir, { recursive: true });
    clearSessionStoreCacheForTest();
    setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
    setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
    seedRoutingDefaultChain(models);
    setProvidersDbPathForTests(path.join(home, "providers.db"));

    for (const ref of models) {
      const provider = ref.split("/")[0] ?? "";
      if (provider && !getProvider(provider)) {
        upsertProvider({ id: provider, type: provider, enabled: true, discovery: false }, "operator");
      }
    }

    const sessionFile = path.join(home, "session.jsonl");
    const storePath = path.join(home, "sessions.json");
    const entry: SessionEntry = {
      sessionId: "sid-outage-cmd",
      sessionFile,
      updatedAt: Date.now(),
    };
    fs.writeFileSync(storePath, JSON.stringify({ [SESSION_KEY]: entry }, null, 2));

    const cfg = {
      agents: {
        defaults: {
          workspace: path.join(home, "player-one"),
          models: Object.fromEntries(models.map((m) => [m, {}])),
        },
        list: [{ id: "main", default: true }, { id: "engram" }],
      },
      session: { store: storePath, mainKey: "main" },
    } as PlayerOneConfig;
    vi.spyOn(configModule, "loadConfig").mockReturnValue(cfg);
    flushRouterCaches();

    const queueStore = createSessionInputQueueStore(getPlayerOneDb());
    return { sessionFile, storePath, queueStore };
  }

  it("cuts a 1-model refused turn cleanly after running inside the session lane (no deadlock), marks held, and skips outward delivery", async () => {
    await withTempHome(async (home) => {
      const { sessionFile, queueStore } = seedEnv(home, ["openai/gpt-6-sol"]);
      const runId = "run-1model-503";
      const key = "msg-1model-503";
      queueStore.enqueue({
        sessionKey: SESSION_KEY,
        idempotencyKey: key,
        input: { kind: "user", text: "status check", inputProvenance: PROVENANCE },
      });
      const release = markAgentRunWorkWatched(runId);

      vi.mocked(runEmbeddedPiAgent).mockImplementationOnce(async (raw) => {
        const call = raw as EmbeddedCall;
        return await enqueueCommandInLane(
          resolveSessionLane(SESSION_KEY),
          async () => {
            call.onRunStarted?.();
            call.onTurnPersisted?.();
            writeTranscript(sessionFile, [
              {
                type: "message",
                id: "prior-u",
                parentId: null,
                message: { role: "user", content: "earlier", idempotencyKey: "msg-0" },
              },
              {
                type: "message",
                id: "cur-u",
                parentId: "prior-u",
                message: { role: "user", content: "status check", idempotencyKey: key },
              },
              {
                type: "message",
                id: "cur-a",
                parentId: "cur-u",
                message: {
                  role: "assistant",
                  content: [],
                  stopReason: "error",
                  errorMessage: "503 Service Unavailable",
                },
              },
            ]);
            noteAgentRunRefusedBeforeWork(call.runId, "timeout");
            emitAgentEvent({
              runId: call.runId!,
              stream: "lifecycle",
              data: { phase: "error", error: "503 Service Unavailable" },
            });
            return {
              payloads: [{ text: "503 Service Unavailable", isError: true }],
              meta: {
                durationMs: 5,
                stopReason: "error",
                agentMeta: { sessionId: "sid-outage-cmd", provider: "openai", model: "gpt-6-sol" },
              },
            };
          },
          { claimsLane: true },
        );
      });

      const res = await Promise.race([
        agentCommand(
          {
            message: "status check",
            sessionKey: SESSION_KEY,
            sessionInputDispatch: true,
            deliver: true,
            clientMessageId: key,
            runId,
            inputProvenance: PROVENANCE,
          },
          runtime,
        ),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("reclaimRefused deadlocked on session lane")), 15_000),
        ),
      ]);

      expect(res?.payloads).toEqual([]);
      expect(readAgentRunRefusedBeforeWork(runId)).toEqual({ reason: "timeout", held: true });
      expect(readTranscriptIds(sessionFile)).toEqual(["session", "prior-u"]);
      expect(vi.mocked(deliveryModule.deliverAgentCommandResult)).not.toHaveBeenCalled();
      release();
    });
  });

  it("cuts a 1-model raw promptError refusal and a 2-model refusal (503 + 429)", async () => {
    await withTempHome(async (home) => {
      const { sessionFile, queueStore } = seedEnv(home, ["openai/gpt-6-sol"]);
      queueStore.enqueue({
        sessionKey: SESSION_KEY,
        idempotencyKey: "msg-raw",
        input: { kind: "user", text: "hi", inputProvenance: PROVENANCE },
      });

      // 1-model raw promptError (not wrapped in ModelFallbackFailureError).
      const runPrompt = "run-1model-raw-prompt-error";
      const relPrompt = markAgentRunWorkWatched(runPrompt);
      vi.mocked(runEmbeddedPiAgent).mockImplementationOnce(async (raw) => {
        const call = raw as EmbeddedCall;
        call.onRunStarted?.();
        call.onTurnPersisted?.();
        writeTranscript(sessionFile, [
          {
            type: "message",
            id: "u1",
            parentId: null,
            message: { role: "user", content: "hi", idempotencyKey: "msg-raw" },
          },
        ]);
        noteAgentRunRefusedBeforeWork(call.runId, "overloaded");
        throw new Error("529 Overloaded");
      });

      await expect(
        agentCommand(
          {
            message: "hi",
            sessionKey: SESSION_KEY,
            sessionInputDispatch: true,
            clientMessageId: "msg-raw",
            runId: runPrompt,
            inputProvenance: PROVENANCE,
          },
          runtime,
        ),
      ).rejects.toThrow("529 Overloaded");
      expect(readAgentRunRefusedBeforeWork(runPrompt)).toEqual({ reason: "overloaded", held: true });
      expect(readTranscriptIds(sessionFile)).toEqual(["session"]);
      relPrompt();
    });

    await withTempHome(async (home) => {
      const { sessionFile, queueStore } = seedEnv(home, ["openai/gpt-6-sol", "anthropic/claude-opus-5-6"]);
      queueStore.enqueue({
        sessionKey: SESSION_KEY,
        idempotencyKey: "msg-2m",
        input: { kind: "user", text: "two-model", inputProvenance: PROVENANCE },
      });
      const run2 = "run-2model-refused";
      const rel2 = markAgentRunWorkWatched(run2);
      let callCount = 0;
      const calledModels: string[] = [];

      vi.mocked(runEmbeddedPiAgent).mockReset();
      vi.mocked(runEmbeddedPiAgent).mockImplementation(async (raw) => {
        callCount += 1;
        const call = raw as EmbeddedCall;
        calledModels.push(`${call.provider ?? ""}/${call.model ?? ""}`);
        call.onRunStarted?.();
        if (callCount === 1) {
          call.onTurnPersisted?.();
          writeTranscript(sessionFile, [
            {
              type: "message",
              id: "u1",
              parentId: null,
              message: { role: "user", content: "two-model", idempotencyKey: "msg-2m" },
            },
            {
              type: "message",
              id: "a1",
              parentId: "u1",
              message: { role: "assistant", content: [], stopReason: "error", errorMessage: "503 Service Unavailable" },
            },
          ]);
          noteAgentRunRefusedBeforeWork(call.runId, "timeout");
          throw new FailoverError("503 Service Unavailable", {
            reason: "timeout",
            provider: "openai",
            model: "gpt-6-sol",
            status: 503,
          });
        }
        fs.appendFileSync(
          sessionFile,
          `${JSON.stringify({
            type: "message",
            id: "a2",
            parentId: "a1",
            message: { role: "assistant", content: [], stopReason: "error", errorMessage: "429 Rate limit reached" },
          })}\n`,
          "utf8",
        );
        noteAgentRunRefusedBeforeWork(call.runId, "rate_limit");
        throw new FailoverError("429 Rate limit reached", {
          reason: "rate_limit",
          provider: "anthropic",
          model: "claude-opus-5-6",
          status: 429,
        });
      });

      await expect(
        agentCommand(
          {
            message: "two-model",
            sessionKey: SESSION_KEY,
            sessionInputDispatch: true,
            clientMessageId: "msg-2m",
            runId: run2,
            inputProvenance: PROVENANCE,
          },
          runtime,
        ),
      ).rejects.toThrow();

      expect(callCount).toBe(2);
      expect(calledModels).toEqual(["openai/gpt-6-sol", "anthropic/claude-opus-5-6"]);
      expect(readAgentRunRefusedBeforeWork(run2)).toEqual({ reason: "rate_limit", held: true });
      expect(readTranscriptIds(sessionFile)).toEqual(["session"]);
      rel2();
    });
  });

  it("does not cut when the queue no longer holds the row (consumeOnClaim) or for Engram inputs", async () => {
    await withTempHome(async (home) => {
      const { sessionFile, storePath, queueStore } = seedEnv(home, ["openai/gpt-6-sol"]);

      // 1. consumeOnClaim row is deleted when claimed -> queueHoldsInput is false -> must NOT cut!
      const consumeKey = "msg-consume-on-claim";
      queueStore.enqueue({
        sessionKey: SESSION_KEY,
        idempotencyKey: consumeKey,
        consumeOnClaim: true,
        input: { kind: "user", text: "one-shot wake", inputProvenance: PROVENANCE },
      });
      const claimed = queueStore.claimReadyHeads({ owner: "worker-test", now: Date.now(), leaseMs: 5_000, limit: 1 });
      expect(claimed).toHaveLength(1);

      const runConsume = "run-consume-on-claim";
      const relConsume = markAgentRunWorkWatched(runConsume);
      vi.mocked(runEmbeddedPiAgent).mockImplementationOnce(async (raw) => {
        const call = raw as EmbeddedCall;
        call.onRunStarted?.();
        call.onTurnPersisted?.();
        writeTranscript(sessionFile, [
          {
            type: "message",
            id: "u-consume",
            parentId: null,
            message: { role: "user", content: "one-shot wake", idempotencyKey: consumeKey },
          },
        ]);
        noteAgentRunRefusedBeforeWork(call.runId, "overloaded");
        throw new Error("529 Overloaded");
      });

      await expect(
        agentCommand(
          {
            message: "one-shot wake",
            sessionKey: SESSION_KEY,
            sessionInputDispatch: true,
            clientMessageId: consumeKey,
            runId: runConsume,
            inputProvenance: PROVENANCE,
          },
          runtime,
        ),
      ).rejects.toThrow("529 Overloaded");

      expect(readAgentRunRefusedBeforeWork(runConsume)?.held).not.toBe(true);
      expect(readTranscriptIds(sessionFile)).toEqual(["session", "u-consume"]);
      relConsume();

      // 2. Engram input with real launch admission: admitted into agentCommandInternalAdmitted, but must NOT cut!
      const db = getPlayerOneDb();
      importLegacyEngramSettings(
        [
          {
            slug: "outage-engram-memory",
            title: "Outage Engram memory",
            sleepEnabled: true,
            thresholdFiles: 1,
            thresholdMinutes: 60,
          },
        ],
        db,
      );
      const leaseOwner = "coordinator:outage-engram-test";
      const queued = enqueueEngram(
        { slug: "outage-engram-memory", triggerKind: "automatic", reason: "files", priority: 1 },
        db,
      );
      const now = Date.now();
      const claimedEngram = claimNextEngram(2, leaseOwner, 5 * 60_000, now, db);
      expect(claimedEngram?.id).toBe(queued.id);
      const engramSessionKey = `agent:engram:sleep:outage-engram-memory:${queued.id}`;
      const leaseExpiresAt = now + 5 * 60_000;
      prepareEngramLaunch(
        {
          queueId: queued.id,
          sessionKey: engramSessionKey,
          targetBinding: {
            memoryId: "memory:outage-engram-memory",
            bindingVersion: 1,
            rootFingerprint: "root:outage-engram-memory",
            workspaceId: "workspace:outage-engram-memory",
            basePath: null,
            foldSourceId: "fold:outage-engram-memory",
            foldProjectSlug: "outage-engram-memory",
            foldProjectId: "fold-project:outage-engram-memory",
            foldEndpointUrl: null,
            layout: "two-zone",
            indexedRoot: "memory",
            excludedRoots: [],
            zones: [{ path: "inbox", policy: "curated" }],
          },
          pendingSnapshot: ["inbox/note.md"],
          leaseOwner,
          leaseExpiresAt,
        },
        db,
      );
      const admission = createEngramLaunchAdmission(
        { queueId: queued.id, sessionKey: engramSessionKey, leaseOwner, expiresAt: leaseExpiresAt },
        db,
      );
      const engramSessionFile = path.join(home, "engram-session.jsonl");
      await SessionStore.upsert(storePath, engramSessionKey, {
        sessionId: `sid-engram-${queued.id}`,
        sessionFile: engramSessionFile,
        updatedAt: now,
      });
      clearSessionStoreCacheForTest();

      const engramKey = "msg-engram";
      queueStore.enqueue({
        sessionKey: engramSessionKey,
        idempotencyKey: engramKey,
        input: { kind: "user", text: "engram job", inputProvenance: PROVENANCE },
      });
      const runEngram = "run-engram";
      const relEngram = markAgentRunWorkWatched(runEngram);
      let engramModelCalled = false;
      vi.mocked(runEmbeddedPiAgent).mockImplementationOnce(async (raw) => {
        engramModelCalled = true;
        const call = raw as EmbeddedCall;
        call.onRunStarted?.();
        call.onTurnPersisted?.();
        writeTranscript(engramSessionFile, [
          {
            type: "message",
            id: "u-engram",
            parentId: null,
            message: { role: "user", content: "engram job", idempotencyKey: engramKey },
          },
        ]);
        noteAgentRunRefusedBeforeWork(call.runId, "overloaded");
        throw new Error("529 Overloaded");
      });

      await expect(
        agentCommand(
          {
            message: "engram job",
            agentId: "engram",
            sessionKey: engramSessionKey,
            sessionInputDispatch: true,
            engramAdmission: admission,
            clientMessageId: engramKey,
            runId: runEngram,
            inputProvenance: PROVENANCE,
          },
          runtime,
        ),
      ).rejects.toThrow("529 Overloaded");

      expect(engramModelCalled).toBe(true);
      expect(readAgentRunRefusedBeforeWork(runEngram)?.held).not.toBe(true);
      expect(readTranscriptIds(engramSessionFile)).toEqual(["session", "u-engram"]);
      relEngram();
    });
  });

  it("leaves the transcript untouched and unheld when another message entered after it or work/thinking started", async () => {
    await withTempHome(async (home) => {
      const { sessionFile, queueStore } = seedEnv(home, ["openai/gpt-6-sol"]);

      for (const mode of ["newer-message", "partway-words", "thinking-only"] as const) {
        const key = `msg-${mode}`;
        queueStore.enqueue({
          sessionKey: SESSION_KEY,
          idempotencyKey: key,
          input: { kind: "user", text: "do work", inputProvenance: PROVENANCE },
        });
        const runId = `run-${mode}`;
        const release = markAgentRunWorkWatched(runId);

        vi.mocked(runEmbeddedPiAgent).mockImplementationOnce(async (raw) => {
          const call = raw as EmbeddedCall;
          call.onRunStarted?.();
          call.onTurnPersisted?.();
          const entries: Array<Record<string, unknown>> = [
            {
              type: "message",
              id: "u1",
              parentId: null,
              message: { role: "user", content: "do work", idempotencyKey: key },
            },
          ];
          if (mode === "newer-message") {
            entries.push({
              type: "message",
              id: "u2",
              parentId: "u1",
              message: { role: "user", content: "later message", idempotencyKey: "msg-later" },
            });
            noteAgentRunRefusedBeforeWork(call.runId, "overloaded");
          } else if (mode === "partway-words") {
            noteAgentRunWorkStarted(call.runId, "answer");
            noteAgentRunRefusedBeforeWork(call.runId, "overloaded");
          } else {
            noteAgentRunRefusedBeforeWork(call.runId, null);
          }
          writeTranscript(sessionFile, entries);
          throw new FailoverError("529 Overloaded", {
            reason: "overloaded",
            provider: "openai",
            model: "gpt-6-sol",
            status: 529,
          });
        });

        await expect(
          agentCommand(
            {
              message: "do work",
              sessionKey: SESSION_KEY,
              sessionInputDispatch: true,
              clientMessageId: key,
              runId,
              inputProvenance: PROVENANCE,
            },
            runtime,
          ),
        ).rejects.toThrow();

        expect(readAgentRunRefusedBeforeWork(runId)?.held, mode).not.toBe(true);
        expect(readTranscriptIds(sessionFile), mode).toContain("u1");
        if (mode === "newer-message") {
          expect(readTranscriptIds(sessionFile)).toContain("u2");
        }
        release();
      }
    });
  });
});
