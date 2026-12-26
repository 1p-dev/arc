import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../../config/sessions.js";
import { deleteSessionStoreEntries, loadSessionStore } from "../../config/sessions.js";
import {
  captureSessionSelectionSnapshot,
  promoteSessionFallbackModel,
  updateSessionStoreAfterAgentRun,
} from "./session-store.js";

/**
 * Entries read back from the SQLite-authoritative store always carry the title
 * columns, materialised as explicit nulls when unset
 * (src/config/sessions/sessions-db.ts:409-417). In-memory fixtures do not, so
 * normalise before comparing the two.
 */
function asStoredEntry(entry: SessionEntry): SessionEntry {
  return {
    title: null,
    titleSource: null,
    titleUpdatedAt: null,
    ...entry,
  } as SessionEntry;
}

function acpMeta() {
  return {
    backend: "acpx",
    agent: "codex",
    runtimeSessionName: "runtime-1",
    mode: "persistent" as const,
    state: "idle" as const,
    lastActivityAt: Date.now(),
  };
}

describe("updateSessionStoreAfterAgentRun", () => {
  it("persists final-call output separately from accumulated tool-loop output", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-session-usage-"));
    const storePath = path.join(dir, "sessions.json");
    const sessionKey = `agent:main:aa:${randomUUID()}`;
    const sessionId = randomUUID();
    const entry: SessionEntry = { sessionId, updatedAt: Date.now() };
    await fs.writeFile(storePath, JSON.stringify({ [sessionKey]: entry }, null, 2), "utf8");
    const sessionStore = { [sessionKey]: entry };

    await updateSessionStoreAfterAgentRun({
      cfg: {} as never,
      sessionId,
      sessionKey,
      storePath,
      sessionStore,
      expectedSelection: captureSessionSelectionSnapshot(entry),
      defaultProvider: "openai",
      defaultModel: "gpt-5.4",
      result: {
        payloads: [{ text: "done" }],
        meta: {
          agentMeta: {
            provider: "openai",
            model: "gpt-5.4",
            usage: { input: 45_000, output: 6_000 },
            lastCallUsage: { input: 20_000, output: 750 },
          },
          stopReason: "end_turn",
        },
      } as never,
    });

    expect(loadSessionStore(storePath, "test", { skipCache: true })[sessionKey]).toMatchObject({
      totalTokens: 20_000,
      outputTokens: 6_000,
      lastCallOutputTokens: 750,
    });
  });

  it("records owner authority for an owner run so later platform turns inherit it", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-session-owner-"));
    const storePath = path.join(dir, "sessions.json");
    const sessionKey = `agent:main:aa:${randomUUID()}`;
    const sessionId = randomUUID();
    const entry: SessionEntry = { sessionId, updatedAt: Date.now() };
    await fs.writeFile(storePath, JSON.stringify({ [sessionKey]: entry }, null, 2), "utf8");
    const sessionStore = { [sessionKey]: entry };

    await updateSessionStoreAfterAgentRun({
      cfg: {} as never,
      sessionId,
      sessionKey,
      storePath,
      sessionStore,
      expectedSelection: captureSessionSelectionSnapshot(entry),
      defaultProvider: "openai",
      defaultModel: "gpt-5.4",
      result: {
        payloads: [{ text: "done" }],
        meta: { stopReason: "end_turn" },
      } as never,
      senderIsOwner: true,
    });

    expect(loadSessionStore(storePath, "test", { skipCache: true })[sessionKey]).toMatchObject({
      ownerAuthority: true,
    });
    // Generous timeout: on a 4-vCPU CI runner the cold runtime graph imports in
    // 7 to 9 minutes and this test then hit the 120 s default (v0.3.183 CI run).
  }, 240_000);

  it("leaves an existing owner-authority stamp alone on a non-owner run", async () => {
    // Scoped external `ek_` API-key runs come through the same post-run write with
    // senderIsOwner false. They must neither set the stamp nor clear one the
    // operator's own turns established.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-session-owner-keep-"));
    const storePath = path.join(dir, "sessions.json");
    const sessionKey = `agent:main:aa:${randomUUID()}`;
    const sessionId = randomUUID();
    const entry: SessionEntry = {
      sessionId,
      updatedAt: Date.now(),
      ownerAuthority: true,
    };
    await fs.writeFile(storePath, JSON.stringify({ [sessionKey]: entry }, null, 2), "utf8");
    const sessionStore = { [sessionKey]: entry };

    await updateSessionStoreAfterAgentRun({
      cfg: {} as never,
      sessionId,
      sessionKey,
      storePath,
      sessionStore,
      expectedSelection: captureSessionSelectionSnapshot(entry),
      defaultProvider: "openai",
      defaultModel: "gpt-5.4",
      result: {
        payloads: [{ text: "done" }],
        meta: { stopReason: "end_turn" },
      } as never,
      senderIsOwner: false,
    });

    expect(loadSessionStore(storePath, "test", { skipCache: true })[sessionKey]).toMatchObject({
      ownerAuthority: true,
    });
  });

  it("does not stamp owner authority for a run that never had it", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-session-owner-none-"));
    const storePath = path.join(dir, "sessions.json");
    const sessionKey = `agent:main:aa:${randomUUID()}`;
    const sessionId = randomUUID();
    const entry: SessionEntry = { sessionId, updatedAt: Date.now() };
    await fs.writeFile(storePath, JSON.stringify({ [sessionKey]: entry }, null, 2), "utf8");
    const sessionStore = { [sessionKey]: entry };

    await updateSessionStoreAfterAgentRun({
      cfg: {} as never,
      sessionId,
      sessionKey,
      storePath,
      sessionStore,
      expectedSelection: captureSessionSelectionSnapshot(entry),
      defaultProvider: "openai",
      defaultModel: "gpt-5.4",
      result: {
        payloads: [{ text: "done" }],
        meta: { stopReason: "end_turn" },
      } as never,
      senderIsOwner: false,
    });

    expect(loadSessionStore(storePath, "test", { skipCache: true })[sessionKey]?.ownerAuthority).toBeUndefined();
  });

  it("increments the memory reminder reply count from the live session row", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-session-store-"));
    const storePath = path.join(dir, "sessions.json");
    const sessionKey = `agent:main:aa:${randomUUID()}`;
    const sessionId = randomUUID();
    const liveEntry: SessionEntry = {
      sessionId,
      updatedAt: Date.now(),
      memoryReminderReplyCount: 5,
    };
    await fs.writeFile(storePath, JSON.stringify({ [sessionKey]: liveEntry }, null, 2), "utf8");
    const sessionStore: Record<string, SessionEntry> = {
      [sessionKey]: { ...liveEntry, memoryReminderReplyCount: 1 },
    };

    await updateSessionStoreAfterAgentRun({
      cfg: {} as never,
      sessionId,
      sessionKey,
      storePath,
      sessionStore,
      expectedSelection: captureSessionSelectionSnapshot(sessionStore[sessionKey]),
      defaultProvider: "openai",
      defaultModel: "gpt-5.4",
      incrementMemoryReminderReply: true,
      result: {
        payloads: [{ text: "done" }],
        meta: {
          aborted: false,
          stopReason: "end_turn",
          agentMeta: { provider: "openai", model: "gpt-5.4" },
        },
      } as never,
    });

    expect(loadSessionStore(storePath, "test", { skipCache: true })[sessionKey]).toMatchObject({
      memoryReminderReplyCount: 6,
    });
    expect(sessionStore[sessionKey]).toMatchObject({
      memoryReminderReplyCount: 6,
    });
  });

  it("preserves ACP metadata when caller has a stale session snapshot", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-session-store-"));
    const storePath = path.join(dir, "sessions.json");
    const sessionKey = `agent:codex:acp:${randomUUID()}`;
    const sessionId = randomUUID();

    const existing: SessionEntry = {
      sessionId,
      updatedAt: Date.now(),
      acp: acpMeta(),
    };
    await fs.writeFile(storePath, JSON.stringify({ [sessionKey]: existing }, null, 2), "utf8");

    const staleInMemory: Record<string, SessionEntry> = {
      [sessionKey]: {
        sessionId,
        updatedAt: Date.now(),
      },
    };

    await updateSessionStoreAfterAgentRun({
      cfg: {} as never,
      sessionId,
      sessionKey,
      storePath,
      sessionStore: staleInMemory,
      expectedSelection: captureSessionSelectionSnapshot(staleInMemory[sessionKey]),
      defaultProvider: "openai",
      defaultModel: "gpt-5.4",
      result: {
        payloads: [],
        meta: {
          aborted: false,
          agentMeta: {
            provider: "openai",
            model: "gpt-5.4",
          },
        },
      } as never,
    });

    const persisted = loadSessionStore(storePath, "test", { skipCache: true })[sessionKey];
    expect(persisted?.acp).toBeDefined();
    expect(staleInMemory[sessionKey]?.acp).toBeDefined();
  }, 480_000);

  it("preserves mid-run loadedTools/loadedSkills against a stale run-start snapshot (clobber regression)", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-session-store-"));
    const storePath = path.join(dir, "sessions.json");
    const sessionKey = `agent:general:subagent:${randomUUID()}`;
    const sessionId = randomUUID();

    // Fresh DB row: tools/skills the agent loaded out-of-band mid-run (tools_load
    // writes through the partial-update path, so the DB row is ahead of any
    // run-start working copy the caller holds).
    const existing: SessionEntry = {
      sessionId,
      updatedAt: Date.now(),
      loadedTools: ["web_fetch", "workspace_write_file"],
      loadedSkills: ["task-worker"],
    };
    await fs.writeFile(storePath, JSON.stringify({ [sessionKey]: existing }, null, 2), "utf8");

    // The caller's in-memory snapshot was captured at run START, before the loads.
    const staleInMemory: Record<string, SessionEntry> = {
      [sessionKey]: {
        sessionId,
        updatedAt: Date.now(),
        loadedTools: [],
        loadedSkills: [],
      },
    };

    await updateSessionStoreAfterAgentRun({
      cfg: {} as never,
      sessionId,
      sessionKey,
      storePath,
      sessionStore: staleInMemory,
      expectedSelection: captureSessionSelectionSnapshot(staleInMemory[sessionKey]),
      defaultProvider: "openai",
      defaultModel: "gpt-5.4",
      result: {
        payloads: [],
        meta: {
          aborted: false,
          agentMeta: { provider: "openai", model: "gpt-5.4" },
        },
      } as never,
    });

    // The post-run persist must NOT revert the mid-run loads (the clobber).
    const persisted = loadSessionStore(storePath, "test", { skipCache: true })[sessionKey];
    expect(persisted?.loadedTools).toEqual(["web_fetch", "workspace_write_file"]);
    expect(persisted?.loadedSkills).toEqual(["task-worker"]);
    // Generous timeout: this session-store integration file is ~120s/test on a
    // loaded dev box (heavy global setup), borderline against the default.
  }, 240_000);

  it("persists latest systemPromptReport for downstream warning dedupe", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-session-store-"));
    const storePath = path.join(dir, "sessions.json");
    const sessionKey = `agent:codex:report:${randomUUID()}`;
    const sessionId = randomUUID();

    const sessionStore: Record<string, SessionEntry> = {
      [sessionKey]: {
        sessionId,
        updatedAt: Date.now(),
      },
    };
    await fs.writeFile(storePath, JSON.stringify(sessionStore, null, 2), "utf8");

    const report = {
      source: "run" as const,
      generatedAt: Date.now(),
      bootstrapTruncation: {
        warningMode: "once" as const,
        warningSignaturesSeen: ["sig-a", "sig-b"],
      },
      systemPrompt: {
        chars: 1,
        projectContextChars: 1,
        nonProjectContextChars: 0,
      },
      injectedWorkspaceFiles: [],
      skills: { promptChars: 0, entries: [] },
      tools: { listChars: 0, schemaChars: 0, entries: [] },
    };

    await updateSessionStoreAfterAgentRun({
      cfg: {} as never,
      sessionId,
      sessionKey,
      storePath,
      sessionStore,
      expectedSelection: captureSessionSelectionSnapshot(sessionStore[sessionKey]),
      defaultProvider: "openai",
      defaultModel: "gpt-5.4",
      result: {
        payloads: [],
        meta: {
          agentMeta: {
            provider: "openai",
            model: "gpt-5.4",
          },
          systemPromptReport: report,
        },
      } as never,
    });

    const persisted = loadSessionStore(storePath, "test", { skipCache: true })[sessionKey];
    expect(persisted?.systemPromptReport?.bootstrapTruncation?.warningSignaturesSeen).toEqual(["sig-a", "sig-b"]);
    expect(sessionStore[sessionKey]?.systemPromptReport?.bootstrapTruncation?.warningMode).toBe("once");
  });

  it("updates run accounting without restoring stale lifecycle state", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-session-store-"));
    const storePath = path.join(dir, "sessions.json");
    const sessionKey = `agent:legal:main:${randomUUID()}`;
    const sessionId = randomUUID();

    const liveEntry: SessionEntry = {
      sessionId,
      updatedAt: Date.now(),
      status: "done",
      startedAt: 1_000,
      endedAt: 5_000,
      runtimeMs: 4_000,
      estimatedCostUsd: 0.5,
      compactionCount: 7,
    };
    await fs.writeFile(storePath, JSON.stringify({ [sessionKey]: liveEntry }, null, 2), "utf8");

    const staleInMemory: Record<string, SessionEntry> = {
      [sessionKey]: {
        sessionId,
        updatedAt: Date.now() - 10_000,
        status: "failed",
        startedAt: 100,
        endedAt: 200,
        runtimeMs: 100,
        estimatedCostUsd: 0.1,
        compactionCount: 1,
      },
    };

    await updateSessionStoreAfterAgentRun({
      cfg: {
        models: {
          providers: {
            openai: {
              models: [
                {
                  id: "gpt-5.4",
                  cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
                },
              ],
            },
          },
        },
      } as never,
      sessionId,
      sessionKey,
      storePath,
      sessionStore: staleInMemory,
      expectedSelection: captureSessionSelectionSnapshot(staleInMemory[sessionKey]),
      defaultProvider: "openai",
      defaultModel: "gpt-5.4",
      result: {
        payloads: [],
        meta: {
          aborted: false,
          agentMeta: {
            provider: "openai",
            model: "gpt-5.4",
            usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
            compactionCount: 2,
          },
        },
      } as never,
    });

    const persisted = loadSessionStore(storePath, "test", { skipCache: true })[sessionKey];
    expect(persisted).toMatchObject({
      status: "done",
      startedAt: 1_000,
      endedAt: 5_000,
      runtimeMs: 4_000,
      modelProvider: "openai",
      model: "gpt-5.4",
      inputTokens: 1_000_000,
      compactionCount: 9,
    });
    expect(persisted?.estimatedCostUsd).toBeCloseTo(1.5, 8);
    expect(staleInMemory[sessionKey]).toMatchObject({
      status: "done",
      startedAt: 1_000,
      endedAt: 5_000,
      runtimeMs: 4_000,
    });
  });

  it("does not overwrite a replacement session or recreate a deleted session", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-session-generation-"));
    const storePath = path.join(dir, "sessions.json");
    const sessionKey = `agent:legal:main:${randomUUID()}`;
    const oldSession: SessionEntry = {
      sessionId: randomUUID(),
      updatedAt: 100,
      providerOverride: "anthropic",
      modelOverride: "claude-primary",
    };
    const replacement: SessionEntry = {
      ...oldSession,
      sessionId: randomUUID(),
      updatedAt: 5_000,
      status: "running",
      label: "Replacement session",
    };
    const sessionStore = { [sessionKey]: oldSession };
    await fs.writeFile(storePath, JSON.stringify({ [sessionKey]: replacement }, null, 2), "utf8");

    const runResult = {
      payloads: [],
      meta: {
        aborted: false,
        systemPromptReport: { source: "run", generatedAt: 123 },
        agentMeta: {
          provider: "anthropic",
          model: "claude-primary",
          usage: { input: 10, output: 5 },
          compactionCount: 1,
        },
      },
    } as never;
    const runParams = {
      cfg: {} as never,
      sessionId: oldSession.sessionId,
      sessionKey,
      storePath,
      sessionStore,
      expectedSelection: captureSessionSelectionSnapshot(oldSession),
      defaultProvider: "anthropic",
      defaultModel: "claude-primary",
      result: runResult,
    };

    await updateSessionStoreAfterAgentRun(runParams);
    expect(loadSessionStore(storePath, "test", { skipCache: true })[sessionKey]).toEqual(asStoredEntry(replacement));
    expect(sessionStore[sessionKey]).toEqual(asStoredEntry(replacement));

    await deleteSessionStoreEntries({ storePath, sessionKeys: [sessionKey] });
    sessionStore[sessionKey] = oldSession;
    await updateSessionStoreAfterAgentRun(runParams);
    expect(loadSessionStore(storePath, "test", { skipCache: true })[sessionKey]).toBeUndefined();
    expect(sessionStore[sessionKey]).toBeUndefined();
  });

  it.each([
    {
      name: "model change",
      selection: { modelOverride: "claude-manual" },
    },
    {
      name: "account change",
      selection: { authProfileOverride: "anthropic:account-b" },
    },
    {
      name: "account source change",
      selection: { authProfileOverrideSource: "user" as const },
    },
    {
      name: "cleared overrides",
      selection: {
        providerOverride: undefined,
        modelOverride: undefined,
        authProfileOverride: undefined,
        authProfileOverrideSource: undefined,
      },
    },
  ])("keeps selection-derived runtime fields cleared after a concurrent $name", async (testCase) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-session-selection-"));
    const storePath = path.join(dir, "sessions.json");
    const sessionKey = `agent:legal:main:${randomUUID()}`;
    const runStart: SessionEntry = {
      sessionId: randomUUID(),
      updatedAt: 100,
      providerOverride: "anthropic",
      modelOverride: "claude-primary",
      authProfileOverride: "anthropic:account-a",
      authProfileOverrideSource: "auto",
      modelProvider: "anthropic",
      model: "claude-primary",
      contextTokens: 200_000,
      inputTokens: 20,
    };
    const live: SessionEntry = {
      ...runStart,
      ...testCase.selection,
      updatedAt: 5_000,
      modelProvider: undefined,
      model: undefined,
      contextTokens: undefined,
    };
    await fs.writeFile(storePath, JSON.stringify({ [sessionKey]: live }, null, 2), "utf8");
    const sessionStore = { [sessionKey]: runStart };

    await updateSessionStoreAfterAgentRun({
      cfg: {} as never,
      sessionId: runStart.sessionId,
      sessionKey,
      storePath,
      sessionStore,
      expectedSelection: captureSessionSelectionSnapshot(runStart),
      defaultProvider: "anthropic",
      defaultModel: "claude-primary",
      result: {
        payloads: [],
        meta: {
          aborted: false,
          agentMeta: {
            provider: "anthropic",
            model: "claude-primary",
            usage: { input: 30, output: 4 },
          },
        },
      } as never,
    });

    const persisted = loadSessionStore(storePath, "test", {
      skipCache: true,
    })[sessionKey];
    expect(persisted?.providerOverride).toBe(testCase.selection.providerOverride ?? live.providerOverride);
    expect(persisted?.modelOverride).toBe(testCase.selection.modelOverride ?? live.modelOverride);
    expect(persisted?.authProfileOverride).toBe(testCase.selection.authProfileOverride ?? live.authProfileOverride);
    expect(persisted?.authProfileOverrideSource).toBe(
      testCase.selection.authProfileOverrideSource ?? live.authProfileOverrideSource,
    );
    expect(persisted?.modelProvider).toBeUndefined();
    expect(persisted?.model).toBeUndefined();
    expect(persisted?.contextTokens).toBeUndefined();
    expect(persisted?.inputTokens).toBe(30);
  });
});

describe("updateSessionStoreAfterAgentRun and the owner's mark", () => {
  type OwnerRun = Pick<Parameters<typeof updateSessionStoreAfterAgentRun>[0], "senderIsOwner" | "ownerAuthoritySource">;

  async function markAfterRun(run: OwnerRun, before: Partial<SessionEntry> = {}): Promise<boolean | undefined> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-session-owner-mark-"));
    const storePath = path.join(dir, "sessions.json");
    const sessionKey = `agent:legal:main:${randomUUID()}`;
    const entry: SessionEntry = { sessionId: randomUUID(), updatedAt: 100, ...before };
    const sessionStore = { [sessionKey]: entry };
    await fs.writeFile(storePath, JSON.stringify(sessionStore, null, 2), "utf8");

    await updateSessionStoreAfterAgentRun({
      cfg: {} as never,
      sessionId: entry.sessionId,
      sessionKey,
      storePath,
      sessionStore,
      expectedSelection: captureSessionSelectionSnapshot(entry),
      defaultProvider: "anthropic",
      defaultModel: "claude-primary",
      result: { payloads: [], meta: { aborted: false } } as never,
      ...run,
    });

    const persisted = loadSessionStore(storePath, "test", { skipCache: true })[sessionKey];
    // The write landed, so an absent mark is this rule's answer.
    expect(persisted?.abortedLastRun).toBe(false);
    return persisted?.ownerAuthority;
  }

  it.each<[string, OwnerRun, true | undefined]>([
    ["the operator's own connection", { senderIsOwner: true, ownerAuthoritySource: "connection" }, true],
    ["a caller that judged its own sender", { senderIsOwner: true }, true],
    ["a harness under its key's owner switch", { senderIsOwner: true, ownerAuthoritySource: "delegated" }, undefined],
    ["the owner's one turn", { senderIsOwner: true, ownerAuthoritySource: "owner-turn" }, undefined],
    ["a mark the run started with", { senderIsOwner: true, ownerAuthoritySource: "session-stamp" }, undefined],
    ["no authority", { senderIsOwner: true, ownerAuthoritySource: "none" }, undefined],
    ["a sender who is not the owner", { senderIsOwner: false }, undefined],
    [
      "a sender who is not the owner, whatever the source",
      { senderIsOwner: false, ownerAuthoritySource: "connection" },
      undefined,
    ],
    ["nothing said", {}, undefined],
  ])("owner by %s: what an unmarked session gets", async (_label, run, expected) => {
    expect(await markAfterRun(run)).toBe(expected);
  });

  it.each<OwnerRun>([
    { senderIsOwner: true, ownerAuthoritySource: "session-stamp" },
    { senderIsOwner: true, ownerAuthoritySource: "delegated" },
    { senderIsOwner: true, ownerAuthoritySource: "owner-turn" },
    { senderIsOwner: false, ownerAuthoritySource: "none" },
  ])("leaves a mark that is already there: %o", async (run) => {
    expect(await markAfterRun(run, { ownerAuthority: true })).toBe(true);
  });
});

describe("promoteSessionFallbackModel", () => {
  // #715, found live on tenant-1a2b3c4e during the 0.3.216 shakedown: when a
  // session was pinned to a model and that model's provider failed, the chain
  // substituted another model and the substitute was written into the
  // session's own override -- wiping both the original choice and the
  // `modelInitiatedBy` stamp saying who made it. One transient outage silently
  // and permanently repinned the session, and nothing returned it when the
  // provider recovered.
  //
  // The ruling: the pin is a wish and the run is a fact. A failover leaves
  // modelOverride, providerOverride and modelInitiatedBy untouched.
  it("leaves an explicit pin, its provider and its actor stamp untouched after a failover", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-session-pin-survives-"));
    const storePath = path.join(dir, "sessions.json");
    const sessionKey = `agent:legal:main:${randomUUID()}`;
    const pinned: SessionEntry = {
      sessionId: randomUUID(),
      updatedAt: 100,
      providerOverride: "anthropic",
      modelOverride: "claude-primary",
      modelInitiatedBy: "agent",
    };
    const sessionStore = { [sessionKey]: pinned };
    await fs.writeFile(storePath, JSON.stringify(sessionStore, null, 2), "utf8");

    const result = await promoteSessionFallbackModel({
      sessionKey,
      storePath,
      sessionStore,
      expectedSelection: captureSessionSelectionSnapshot(pinned),
      provider: "openai",
      model: "gpt-fallback",
    });

    expect(result.promoted).toBe(false);
    expect(result.entry).toMatchObject({
      providerOverride: "anthropic",
      modelOverride: "claude-primary",
      modelInitiatedBy: "agent",
    });
    // And nothing was written to disk either: the session returns to its
    // pinned model by itself once the provider recovers.
    const onDisk = loadSessionStore(storePath, "test", { skipCache: true })[sessionKey];
    expect(onDisk?.modelOverride).toBe("claude-primary");
    expect(onDisk?.providerOverride).toBe("anthropic");
    expect(onDisk?.modelInitiatedBy).toBe("agent");
  });

  it("protects an OPERATOR pin exactly as it protects an agent's", async () => {
    // The discriminator is the presence of an explicit override, never the
    // value of `modelInitiatedBy` -- an operator's pin from the dashboard
    // carries no stamp at all, and is no less explicit for it.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-session-pin-operator-"));
    const storePath = path.join(dir, "sessions.json");
    const sessionKey = `agent:legal:main:${randomUUID()}`;
    const pinned: SessionEntry = {
      sessionId: randomUUID(),
      updatedAt: 100,
      providerOverride: "anthropic",
      modelOverride: "claude-primary",
    };
    const sessionStore = { [sessionKey]: pinned };
    await fs.writeFile(storePath, JSON.stringify(sessionStore, null, 2), "utf8");

    const result = await promoteSessionFallbackModel({
      sessionKey,
      storePath,
      sessionStore,
      expectedSelection: captureSessionSelectionSnapshot(pinned),
      provider: "openai",
      model: "gpt-fallback",
    });

    expect(result.promoted).toBe(false);
    expect(result.entry?.modelOverride).toBe("claude-primary");
    expect(result.entry?.modelInitiatedBy).toBeUndefined();
  });

  it("leaves the displaced model's effort behind when it promotes the substitute", async () => {
    // The mai thread of 2026-09-15: once the substitute is the session's
    // model, the level the entry still carries was chosen against the model
    // the chat left, and providers do not share an effort vocabulary. Ruling
    // O3 (2026-09-04, "the effort level follows the default") already says so
    // for the picker's switch; the automatic move is the same event.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-session-promote-effort-"));
    const storePath = path.join(dir, "sessions.json");
    const sessionKey = `agent:legal:main:${randomUUID()}`;
    const unpinned: SessionEntry = { sessionId: randomUUID(), updatedAt: 100, thinkingLevel: "medium" };
    const sessionStore = { [sessionKey]: unpinned };
    await fs.writeFile(storePath, JSON.stringify(sessionStore, null, 2), "utf8");

    const result = await promoteSessionFallbackModel({
      sessionKey,
      storePath,
      sessionStore,
      expectedSelection: captureSessionSelectionSnapshot(unpinned),
      provider: "xai",
      model: "grok-4.6",
    });

    expect(result.promoted).toBe(true);
    expect(result.entry?.modelOverride).toBe("grok-4.6");
    expect(result.entry?.thinkingLevel).toBeUndefined();
    const onDisk = loadSessionStore(storePath, "test", { skipCache: true })[sessionKey];
    expect(onDisk?.thinkingLevel).toBeUndefined();
  });

  it("keeps a level the operator typed on the turn and drops one that belonged to the pin", async () => {
    // tenant-1a2b3c4e 0.3.238, shakedown item 12: the level was typed into the
    // same sessions.patch that set the pin, so it reads back with source
    // "session" and used to survive the promotion untouched. Only a level
    // typed on THIS turn is a live instruction and travels.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-session-promote-turn-effort-"));
    const storePath = path.join(dir, "sessions.json");
    const droppedKey = `agent:legal:main:${randomUUID()}`;
    const keptKey = `agent:legal:main:${randomUUID()}`;
    const seed = (): SessionEntry => ({ sessionId: randomUUID(), updatedAt: 100, thinkingLevel: "low" });
    const sessionStore = { [droppedKey]: seed(), [keptKey]: seed() };
    await fs.writeFile(storePath, JSON.stringify(sessionStore, null, 2), "utf8");

    const dropped = await promoteSessionFallbackModel({
      sessionKey: droppedKey,
      storePath,
      sessionStore,
      expectedSelection: captureSessionSelectionSnapshot(sessionStore[droppedKey]),
      provider: "anthropic",
      model: "claude-opus-5",
    });
    expect(dropped.promoted).toBe(true);
    expect(dropped.entry?.thinkingLevel).toBeUndefined();

    const kept = await promoteSessionFallbackModel({
      sessionKey: keptKey,
      storePath,
      sessionStore,
      expectedSelection: captureSessionSelectionSnapshot(sessionStore[keptKey]),
      provider: "anthropic",
      model: "claude-opus-5",
      turnThinkingLevel: "low",
    });
    expect(kept.promoted).toBe(true);
    expect(kept.entry?.thinkingLevel).toBe("low");

    const onDisk = loadSessionStore(storePath, "test", { skipCache: true });
    expect(onDisk[droppedKey]?.thinkingLevel).toBeUndefined();
    expect(onDisk[keptKey]?.thinkingLevel).toBe("low");
  });

  it("still promotes a session nobody pinned", async () => {
    // The case automatic promotion was built for: the chain's own head is not
    // a choice anyone made, so moving off a durably dead model is a service.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-session-pin-absent-"));
    const storePath = path.join(dir, "sessions.json");
    const sessionKey = `agent:legal:main:${randomUUID()}`;
    const unpinned: SessionEntry = { sessionId: randomUUID(), updatedAt: 100 };
    const sessionStore = { [sessionKey]: unpinned };
    await fs.writeFile(storePath, JSON.stringify(sessionStore, null, 2), "utf8");

    const result = await promoteSessionFallbackModel({
      sessionKey,
      storePath,
      sessionStore,
      expectedSelection: captureSessionSelectionSnapshot(unpinned),
      provider: "openai",
      model: "gpt-fallback",
      failedModel: "anthropic/claude-dead",
    });

    expect(result.promoted).toBe(true);
    expect(result.entry).toMatchObject({
      providerOverride: "openai",
      modelOverride: "gpt-fallback",
      // The chat's chip says a fallback chose it, not the operator (the production sweep, phase 2).
      modelPromotedFrom: "anthropic/claude-dead",
    });
  });

  it.each([
    { name: "with no model of its own", model: {} },
    {
      name: "beside a model Auto chose",
      model: { providerOverride: "anthropic", modelOverride: "claude-primary", modelInitiatedBy: "auto" as const },
    },
    {
      name: "beside a model an earlier fallback left",
      model: {
        providerOverride: "anthropic",
        modelOverride: "claude-primary",
        modelPromotedFrom: "google/gemini-dead",
      },
    },
  ])("keeps an account picked for the chat $name when a fallback answers", async ({ model }) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-session-picked-account-"));
    const storePath = path.join(dir, "sessions.json");
    const sessionKey = `agent:legal:main:${randomUUID()}`;
    const picked: SessionEntry = {
      sessionId: randomUUID(),
      updatedAt: 100,
      ...model,
      authProfileOverride: "anthropic:account-a",
      authProfileOverrideSource: "user",
    };
    const sessionStore = { [sessionKey]: picked };
    await fs.writeFile(storePath, JSON.stringify(sessionStore, null, 2), "utf8");

    const result = await promoteSessionFallbackModel({
      sessionKey,
      storePath,
      sessionStore,
      expectedSelection: captureSessionSelectionSnapshot(picked),
      provider: "openai",
      model: "gpt-fallback",
      failedModel: "anthropic/claude-primary",
    });

    expect(result.promoted).toBe(false);
    const onDisk = loadSessionStore(storePath, "test", { skipCache: true })[sessionKey];
    expect(onDisk?.authProfileOverride).toBe("anthropic:account-a");
    expect(onDisk?.authProfileOverrideSource).toBe("user");
    expect(onDisk?.providerOverride).toBe(picked.providerOverride);
    expect(onDisk?.modelOverride).toBe(picked.modelOverride);
  });

  it("treats a blank pin as no pin", async () => {
    // Same reading as the resolver's (`resolveSessionModelChoice` trims), so
    // the writer and the resolver cannot disagree about what a pin is.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-session-pin-blank-"));
    const storePath = path.join(dir, "sessions.json");
    const sessionKey = `agent:legal:main:${randomUUID()}`;
    const blank: SessionEntry = {
      sessionId: randomUUID(),
      updatedAt: 100,
      modelOverride: "   ",
    };
    const sessionStore = { [sessionKey]: blank };
    await fs.writeFile(storePath, JSON.stringify(sessionStore, null, 2), "utf8");

    const result = await promoteSessionFallbackModel({
      sessionKey,
      storePath,
      sessionStore,
      expectedSelection: captureSessionSelectionSnapshot(blank),
      provider: "openai",
      model: "gpt-fallback",
    });

    expect(result.promoted).toBe(true);
    expect(result.entry?.modelOverride).toBe("gpt-fallback");
  });

  it("promotes from the fresh row without restoring stale lifecycle state", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-session-promotion-"));
    const storePath = path.join(dir, "sessions.json");
    const sessionKey = `agent:legal:main:${randomUUID()}`;
    const sessionId = randomUUID();
    // Deliberately UNPINNED: automatic promotion only applies to a session
    // nobody pinned (#715). The subject here is lifecycle-state freshness.
    const runStart: SessionEntry = {
      sessionId,
      updatedAt: 100,
      status: "failed",
      authProfileOverride: "anthropic:account-a",
      authProfileOverrideSource: "auto",
    };
    const live: SessionEntry = {
      ...runStart,
      updatedAt: 5_000,
      status: "done",
      startedAt: 1_000,
      endedAt: 5_000,
      runtimeMs: 4_000,
      label: "Concurrent title",
      loadedTools: ["context_search"],
      modelProvider: "anthropic",
      model: "claude-primary",
      contextTokens: 200_000,
      fallbackNoticeSelectedModel: "anthropic/claude-primary",
      fallbackNoticeActiveModel: "openai/gpt-fallback",
      fallbackNoticeReason: "rate limit",
    };
    await fs.writeFile(storePath, JSON.stringify({ [sessionKey]: live }, null, 2), "utf8");
    const sessionStore = { [sessionKey]: runStart };

    const result = await promoteSessionFallbackModel({
      sessionKey,
      storePath,
      sessionStore,
      expectedSelection: captureSessionSelectionSnapshot(runStart),
      provider: "openai",
      model: "gpt-fallback",
    });

    expect(result.promoted).toBe(true);
    expect(result.entry).toMatchObject({
      status: "done",
      startedAt: 1_000,
      endedAt: 5_000,
      runtimeMs: 4_000,
      label: "Concurrent title",
      loadedTools: ["context_search"],
      providerOverride: "openai",
      modelOverride: "gpt-fallback",
    });
    expect(result.entry?.modelProvider).toBeUndefined();
    expect(result.entry?.model).toBeUndefined();
    expect(result.entry?.contextTokens).toBeUndefined();
    expect(result.entry?.authProfileOverride).toBeUndefined();
    expect(result.entry?.authProfileOverrideSource).toBeUndefined();
    expect(result.entry?.fallbackNoticeSelectedModel).toBeUndefined();
    expect(result.entry?.fallbackNoticeActiveModel).toBeUndefined();
    expect(result.entry?.fallbackNoticeReason).toBeUndefined();
  });

  it("does not overwrite a model or account changed while the run was active", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-session-promotion-"));
    const storePath = path.join(dir, "sessions.json");
    const sessionKey = `agent:legal:main:${randomUUID()}`;
    const sessionId = randomUUID();
    const runStart: SessionEntry = {
      sessionId,
      updatedAt: 100,
      providerOverride: "anthropic",
      modelOverride: "claude-primary",
      authProfileOverride: "anthropic:account-a",
      authProfileOverrideSource: "user",
    };
    const operatorChanged: SessionEntry = {
      ...runStart,
      updatedAt: 6_000,
      providerOverride: "openai",
      modelOverride: "gpt-manual",
      authProfileOverride: "openai:account-b",
    };
    await fs.writeFile(storePath, JSON.stringify({ [sessionKey]: operatorChanged }, null, 2), "utf8");
    const sessionStore = { [sessionKey]: runStart };

    const result = await promoteSessionFallbackModel({
      sessionKey,
      storePath,
      sessionStore,
      expectedSelection: captureSessionSelectionSnapshot(runStart),
      provider: "google",
      model: "gemini-fallback",
    });

    expect(result.promoted).toBe(false);
    expect(result.entry).toMatchObject({
      providerOverride: "openai",
      modelOverride: "gpt-manual",
      authProfileOverride: "openai:account-b",
    });
  });

  it("does not promote a replacement session or recreate a deleted session", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-session-promotion-generation-"));
    const storePath = path.join(dir, "sessions.json");
    const sessionKey = `agent:legal:main:${randomUUID()}`;
    const oldSession: SessionEntry = {
      sessionId: randomUUID(),
      updatedAt: 100,
      providerOverride: "anthropic",
      modelOverride: "claude-primary",
    };
    const replacement: SessionEntry = {
      ...oldSession,
      sessionId: randomUUID(),
      updatedAt: 5_000,
      label: "Replacement session",
    };
    const sessionStore = { [sessionKey]: oldSession };
    await fs.writeFile(storePath, JSON.stringify({ [sessionKey]: replacement }, null, 2), "utf8");

    const params = {
      sessionKey,
      storePath,
      sessionStore,
      expectedSelection: captureSessionSelectionSnapshot(oldSession),
      provider: "openai",
      model: "gpt-fallback",
    };
    const replaced = await promoteSessionFallbackModel(params);
    expect(replaced.promoted).toBe(false);
    expect(replaced.entry).toEqual(asStoredEntry(replacement));
    expect(loadSessionStore(storePath, "test", { skipCache: true })[sessionKey]).toEqual(asStoredEntry(replacement));

    await deleteSessionStoreEntries({ storePath, sessionKeys: [sessionKey] });
    sessionStore[sessionKey] = oldSession;
    const deleted = await promoteSessionFallbackModel(params);
    expect(deleted).toEqual({ promoted: false, entry: undefined });
    expect(loadSessionStore(storePath, "test", { skipCache: true })[sessionKey]).toBeUndefined();
    expect(sessionStore[sessionKey]).toBeUndefined();
  });

  it("lets accounting record the model selected by a successful automatic promotion", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-session-promoted-accounting-"));
    const storePath = path.join(dir, "sessions.json");
    const sessionKey = `agent:legal:main:${randomUUID()}`;
    // Unpinned, for the same reason as above: this test's subject is the
    // accounting that follows a promotion, not whether one may happen.
    const runStart: SessionEntry = {
      sessionId: randomUUID(),
      updatedAt: 100,
    };
    const sessionStore = { [sessionKey]: runStart };
    await fs.writeFile(storePath, JSON.stringify(sessionStore, null, 2), "utf8");

    const promotion = await promoteSessionFallbackModel({
      sessionKey,
      storePath,
      sessionStore,
      expectedSelection: captureSessionSelectionSnapshot(runStart),
      provider: "openai",
      model: "gpt-fallback",
    });
    expect(promotion.promoted).toBe(true);
    expect(promotion.entry).toBeDefined();

    await updateSessionStoreAfterAgentRun({
      cfg: {} as never,
      sessionId: runStart.sessionId,
      sessionKey,
      storePath,
      sessionStore,
      expectedSelection: captureSessionSelectionSnapshot(promotion.entry),
      defaultProvider: "anthropic",
      defaultModel: "claude-primary",
      fallbackProvider: "openai",
      fallbackModel: "gpt-fallback",
      result: {
        payloads: [{ text: "recovered" }],
        meta: {
          agentMeta: { provider: "openai", model: "gpt-fallback" },
          stopReason: "end_turn",
        },
      } as never,
    });

    expect(loadSessionStore(storePath, "test", { skipCache: true })[sessionKey]).toMatchObject({
      providerOverride: "openai",
      modelOverride: "gpt-fallback",
      modelProvider: "openai",
      model: "gpt-fallback",
    });
  });
});
