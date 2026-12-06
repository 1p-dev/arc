import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent/core/extensions/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { resolvePiCredentialMapFromStore } from "../pi-auth-credentials.js";
import { clearCompactionRefusalForTests, takeCompactionRefusal } from "./compaction-refusal.js";
import { setCompactionSafeguardRuntime } from "./compaction-safeguard-runtime.js";

/**
 * T-1207 (folded into #1020 with T-1206): compaction's fallback key comes from pi's registry, which is seeded from
 * `resolvePiCredentialMapFromStore`. That map took the first stored credential of each provider, so a compaction on a
 * provider other than the chat's could send the key of an account turned off by the operator, suspended, cooling down
 * or off in Arc. The map now takes the provider's account order and leaves those accounts out; with none left, the
 * compaction keeps the history and says which accounts and why.
 *
 * pi's registry is stood in for by the map itself: `getApiKeyAndHeaders` answers what the map holds for the provider.
 */

const state = vi.hoisted(() => ({ store: { version: 1, profiles: {} } as unknown }));

vi.mock("../auth-profiles/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth-profiles/store.js")>();
  return {
    ...actual,
    loadAuthProfileStoreForRuntime: () => state.store,
    ensureAuthProfileStore: () => state.store,
  };
});

const { default: compactionSafeguardExtension, __testing } = await import("./compaction-safeguard.js");

const NOW = Date.now();
const FUTURE = NOW + 60 * 60 * 1000;
const OPERATION_ID = "accounts-left-out-op";
const KEY_A = "test-left-out-key-a"; // secret-scan-ok: inert fixture
const KEY_B = "test-left-out-key-b"; // secret-scan-ok: inert fixture

const CHECKPOINT = [
  "## Goal",
  "Continue the active task.",
  "## Progress",
  "Implementation is in progress.",
  "## Decisions",
  "Keep the current flow.",
  "## Constraints/Rules",
  "Preserve safety checks.",
  "## Pending user asks",
  "Provide a status update.",
  "## Next steps",
  "Verify the result.",
  "## Critical context",
  "The checkpoint must remain actionable.",
  "## Exact identifiers",
  "None captured.",
].join("\n");

const sentKeys: string[] = [];

function twoKeys(extra: Partial<AuthProfileStore> = {}): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "anthropic:a": { type: "api_key", provider: "anthropic", key: KEY_A }, // secret-scan-ok
      "anthropic:b": { type: "api_key", provider: "anthropic", key: KEY_B }, // secret-scan-ok
    },
    order: { anthropic: ["anthropic:a", "anthropic:b"] },
    ...extra,
  };
}

beforeEach(() => {
  sentKeys.length = 0;
  clearCompactionRefusalForTests();
  __testing.setPersistSessionAccountMoveForTest(async () => {});
  __testing.setSummarizeInStagesV2ForTest(async (params) => {
    sentKeys.push(params.apiKey);
    return { checkpoint: CHECKPOINT, reportFragments: [], reportStatus: "reportless" };
  });
});

afterEach(() => {
  __testing.setSummarizeInStagesV2ForTest();
  __testing.setPersistSessionAccountMoveForTest();
});

function stubSessionManager(): ExtensionContext["sessionManager"] {
  return {
    getCwd: () => "/stub",
    getSessionDir: () => "/stub",
    getSessionId: () => "stub-id",
    getSessionFile: () => undefined,
    getLeafId: () => null,
    getLeafEntry: () => undefined,
    getEntry: () => undefined,
    getLabel: () => undefined,
    getBranch: () => [],
    buildContextEntries: () => [],
    getHeader: () => null,
    getEntries: () => [],
    getTree: () => [],
    getSessionName: () => undefined,
  };
}

type CompactionHandler = (event: unknown, ctx: unknown) => Promise<unknown>;

function compactionHandler(): CompactionHandler {
  let handler: CompactionHandler | undefined;
  compactionSafeguardExtension({
    on: vi.fn((event: string, registered: CompactionHandler) => {
      if (event === "session_before_compact") {
        handler = registered;
      }
    }),
  } as unknown as ExtensionAPI);
  if (!handler) {
    throw new Error("the safeguard registered no compaction handler");
  }
  const registered = handler;
  return async (event, ctx) => {
    const preparation = (event as { preparation: { messagesToSummarize: AgentMessage[]; firstKeptEntryId: string } })
      .preparation;
    const branchEntries = preparation.messagesToSummarize.map((message, index) => ({
      type: "message" as const,
      id: `source-entry-${index}`,
      parentId: index > 0 ? `source-entry-${index - 1}` : null,
      timestamp: new Date(index + 1).toISOString(),
      message,
    }));
    branchEntries.push({
      type: "message",
      id: preparation.firstKeptEntryId,
      parentId: branchEntries.at(-1)?.id ?? null,
      timestamp: new Date(branchEntries.length + 1).toISOString(),
      message: { role: "user", content: "retained", timestamp: branchEntries.length + 1 } as AgentMessage,
    });
    return await registered({ ...(event as object), branchEntries }, ctx);
  };
}

function compactionEvent() {
  return {
    preparation: {
      messagesToSummarize: [{ role: "user", content: "summarize me", timestamp: 1 }] as AgentMessage[],
      turnPrefixMessages: [] as AgentMessage[],
      firstKeptEntryId: "entry-1",
      tokensBefore: 1000,
      fileOps: { read: [], edited: [], written: [] },
      settings: { reserveTokens: 4000 },
      previousSummary: undefined,
      isSplitTurn: false,
    },
    customInstructions: "",
    signal: new AbortController().signal,
  };
}

/** The compaction model: Claude "Y", on a provider other than the chat's. */
function compactionModel(): Model<Api> {
  return {
    id: "claude-model-y",
    name: "claude-model-y",
    provider: "anthropic",
    api: "anthropic-messages",
    baseUrl: "https://fixture.invalid",
    contextWindow: 128_000,
    maxTokens: 8_000,
    reasoning: false,
    input: ["text"],
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  };
}

async function compact(store: AuthProfileStore) {
  state.store = store;
  const sessionManager = stubSessionManager();
  setCompactionSafeguardRuntime(sessionManager, {
    model: compactionModel(),
    agentDir: "/tmp/agent-accounts-left-out-fixture",
    activeOperationId: OPERATION_ID,
    sessionKey: "agent:main:chat:accounts-left-out",
  });
  const registryKey = resolvePiCredentialMapFromStore(store)["anthropic"];
  const ctx = {
    model: undefined,
    sessionManager,
    modelRegistry: {
      getApiKeyAndHeaders: async () =>
        registryKey?.type === "api_key" ? { ok: true, apiKey: registryKey.key, headers: {} } : { ok: false },
    },
  };
  return (await compactionHandler()(compactionEvent(), ctx)) as { cancel?: boolean };
}

describe("compaction never takes the key of an account that may not be used (T-1207)", () => {
  it("a normal account still compacts, on its own key", async () => {
    const result = await compact(twoKeys());
    expect(result.cancel).not.toBe(true);
    expect(sentKeys).toEqual([KEY_A]);
  });

  it("an account the operator turned off is skipped", async () => {
    const result = await compact(twoKeys({ operatorDisabled: { "anthropic:a": { setAt: NOW - 1000 } } }));
    expect(result.cancel).not.toBe(true);
    expect(sentKeys).toEqual([KEY_B]);
  });

  it("a suspended account is skipped", async () => {
    const result = await compact(
      twoKeys({
        usageStats: { "anthropic:a": { disabledUntil: FUTURE, disabledReason: "suspended", errorCount: 1 } },
      }),
    );
    expect(result.cancel).not.toBe(true);
    expect(sentKeys).toEqual([KEY_B]);
  });

  it("an account in a hard cooldown is skipped", async () => {
    const result = await compact(
      twoKeys({
        usageStats: {
          "anthropic:a": { errorCount: 1, usageCooldownUntil: FUTURE, usageCooldownReason: "weekly-limit" },
        },
      }),
    );
    expect(result.cancel).not.toBe(true);
    expect(sentKeys).toEqual([KEY_B]);
  });

  it("an account off in Arc is skipped", async () => {
    const result = await compact(
      twoKeys({ arcUse: { "anthropic:a": { allowed: false, by: "operator", at: "2026-12-06T17:00:00.000Z" } } }),
    );
    expect(result.cancel).not.toBe(true);
    expect(sentKeys).toEqual([KEY_B]);
  });

  it("an account cooling on model X only still compacts on model Y", async () => {
    const result = await compact(
      twoKeys({
        usageStats: {
          "anthropic:a": { modelCooldowns: { "claude-model-x": { until: FUTURE, reason: "model_cooldown" } } },
        },
      }),
    );
    expect(result.cancel).not.toBe(true);
    expect(sentKeys).toEqual([KEY_A]);
  });

  it("keeps the account order, not the order the accounts were stored in", () => {
    expect(resolvePiCredentialMapFromStore(twoKeys({ order: { anthropic: ["anthropic:b", "anthropic:a"] } }))).toEqual(
      { anthropic: { type: "api_key", key: KEY_B } },
    );
  });

  it("with every account left out, makes no call, keeps the history and says which accounts and why", async () => {
    const result = await compact(
      twoKeys({
        arcUse: { "anthropic:a": { allowed: false, by: "operator", at: "2026-12-06T17:00:00.000Z" } },
        operatorDisabled: { "anthropic:b": { setAt: NOW - 1000 } },
      }),
    );
    expect(result.cancel).toBe(true);
    expect(sentKeys).toEqual([]);
    expect(takeCompactionRefusal(OPERATION_ID)).toEqual({
      operationId: OPERATION_ID,
      outcome: "skipped",
      reason: "no usable account for anthropic: anthropic:a (not used in Arc), anthropic:b (turned off)",
    });
  });
});
