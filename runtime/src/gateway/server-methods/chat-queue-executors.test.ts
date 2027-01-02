import { beforeEach, describe, expect, it, vi } from "vitest";
import type { QueuedSessionInput } from "../../agents/session-input/types.js";
import { ACCOUNT_PIN_SOURCE_NOT_STATED } from "../../config/sessions/account-pin-source.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { SessionPatchModelRefusal } from "../sessions-patch.js";
import type { GatewayRequestContext } from "./types.js";

const state = vi.hoisted(() => ({
  refusal: undefined as SessionPatchModelRefusal | undefined,
  stored: undefined as SessionEntry | undefined,
  pickedAt: undefined as number | undefined,
  broadcasts: [] as Array<{ event: string; payload: Record<string, unknown> }>,
  entry: {
    sessionId: "sess-queued-switch",
    updatedAt: 1,
    providerOverride: "anthropic",
    modelOverride: "claude-fable-5-2",
    thinkingLevel: "high",
    fastMode: true,
    fastModeCostShown: true,
  } as SessionEntry,
}));

vi.mock("../../agents/pi-embedded-runner/runs.js", () => ({
  isEmbeddedPiRunActive: () => false,
  getActiveEmbeddedRunPassiveWriter: () => undefined,
}));

vi.mock("../../acp/control-plane/manager.js", () => ({
  getAcpSessionManager: () => ({ hasRunningTurn: () => false }),
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({ session: { mainKey: "main" } }),
}));

vi.mock("../../config/sessions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/sessions.js")>()),
  updateSessionStoreKeys: async (params: { mutate: (store: Record<string, SessionEntry>) => Promise<unknown> }) => {
    const store: Record<string, SessionEntry> = {
      "agent:manager:subagent:a2a-plan": structuredClone(state.entry),
    };
    const result = await params.mutate(store);
    state.stored = store["agent:manager:subagent:a2a-plan"];
    return result;
  },
}));

vi.mock("../session-utils.js", () => ({
  loadSessionEntry: (key: string) => ({
    canonicalKey: key,
    entry: structuredClone(state.entry),
    storePath: "/tmp/chat-queue-executors/sessions.json",
    cfg: { session: { mainKey: "main" } },
  }),
  resolveGatewaySessionStoreTarget: ({ key }: { key: string }) => ({
    canonicalKey: key,
    storePath: "/tmp/chat-queue-executors/sessions.json",
    storeKeys: [key],
  }),
  migrateAndPruneGatewaySessionStoreKey: ({ key }: { key: string }) => ({
    primaryKey: key,
  }),
  resolveSessionThinkingState: () => ({
    level: "high",
    isOverride: true,
    source: "session",
  }),
}));

vi.mock("../session-cooldown-release.js", () => ({
  releaseSessionCooldownWaitIfModelRoutable: async () => false,
}));

vi.mock("../system-entry.js", () => ({
  appendSystemEntry: () => ({ ok: true }),
  appendModelFitRefusalSystemEntry: async () => ({ ok: true }),
}));

vi.mock("../sessions-patch.js", () => ({
  applySessionsPatchToStore: async (params: {
    store: Record<string, SessionEntry>;
    storeKey: string;
    patch: { model?: string | null };
    pickedAt?: number;
  }) => {
    state.pickedAt = params.pickedAt;
    if (state.refusal) {
      // As the real one does: the pool is written though the model is refused.
      params.store[params.storeKey] = { ...params.store[params.storeKey], poolId: "g1" };
      return { ok: true as const, entry: params.store[params.storeKey], modelRefused: state.refusal };
    }
    const next: SessionEntry = {
      ...params.store[params.storeKey],
      providerOverride: "anthropic",
      modelOverride: "claude-fable-5-2",
    };
    if (params.patch.model === "anthropic/claude-fable-5-2") {
      next.providerOverride = "anthropic";
      next.modelOverride = "claude-fable-5-2";
    }
    params.store[params.storeKey] = next;
    state.entry = next;
    return { ok: true as const, entry: next };
  },
}));

const { clearAcceptPending, markAcceptPending } = await import("../accept-pending.js");
const { createComposerSessionSettingsApplier } = await import("./chat-queue-executors.js");

function makeContext(): GatewayRequestContext {
  return {
    chatAbortControllers: new Map(),
    getSessionEventSubscriberConnIds: () => new Set(["conn-1"]),
    broadcastToConnIds: (event: string, payload: unknown) => {
      state.broadcasts.push({ event, payload: payload as Record<string, unknown> });
    },
  } as unknown as GatewayRequestContext;
}

beforeEach(() => {
  state.broadcasts = [];
  state.refusal = undefined;
  state.stored = undefined;
});

describe("createComposerSessionSettingsApplier", () => {
  it("broadcasts sessions.changed with reason 'patch' so the composer refreshes its model picker", async () => {
    const applier = createComposerSessionSettingsApplier({
      getGatewayContext: () => makeContext(),
      loadGatewayModelCatalog: async () => [],
    });

    const item = {
      id: "item-1",
      sessionKey: "agent:manager:subagent:a2a-plan",
      itemKind: "session-settings",
      patch: { model: "anthropic/claude-fable-5-2" },
    } as unknown as QueuedSessionInput;

    const outcome = await applier(item, new AbortController().signal);
    expect(outcome).toBe("applied");
    expect(state.broadcasts).toHaveLength(1);
    expect(state.broadcasts[0]?.event).toBe("sessions.changed");
    expect(state.broadcasts[0]?.payload).toMatchObject({
      sessionKey: "agent:manager:subagent:a2a-plan",
      reason: "patch",
      effectiveThinkingLevel: "high",
      thinkingLevelIsOverride: true,
      fastMode: true,
    });
    expect(state.broadcasts[0]?.payload).not.toHaveProperty("phase");
  });

  it.each<[string, SessionPatchModelRefusal, string]>([
    [
      "comes with its words",
      { kind: "MODEL_NOT_IN_POOL", candidate: "kimi/kimi-for-coding", message: "Can't switch." },
      "Can't switch.",
    ],
    [
      "comes with its numbers only",
      {
        kind: "MODEL_TOO_SMALL",
        candidate: "kimi/kimi-for-coding",
        required: 180_000,
        candidateContextWindow: 128_000,
      },
      "this thread is ~180k tokens; that model's window is 128k",
    ],
  ])("stores nothing of a queued change whose model is refused, when the refusal %s", async (_how, refusal, words) => {
    state.refusal = refusal;
    const applier = createComposerSessionSettingsApplier({
      getGatewayContext: () => makeContext(),
      loadGatewayModelCatalog: async () => [],
    });
    const item = {
      id: "item-refused",
      idempotencyKey: "queued-1",
      sessionKey: "agent:manager:subagent:a2a-plan",
      itemKind: "session-settings",
      patch: { model: "kimi/kimi-for-coding", poolId: "g1" },
    } as unknown as QueuedSessionInput;

    expect(await applier(item, new AbortController().signal)).toEqual({ failed: expect.stringContaining(words) });
    expect(state.stored).toEqual(state.entry);
    expect(state.stored).not.toHaveProperty("poolId");
    expect(state.broadcasts).toEqual([]);
  });

  it("says when the change was made, not when its row was last touched", async () => {
    const applier = createComposerSessionSettingsApplier({
      getGatewayContext: () => makeContext(),
      loadGatewayModelCatalog: async () => [],
    });
    const item = {
      id: "item-fast",
      sessionKey: "agent:manager:subagent:a2a-plan",
      itemKind: "session-settings",
      patch: { fastMode: true, fastModeCostShown: true },
      createdAt: 5,
      updatedAt: 9,
    } as unknown as QueuedSessionInput;
    expect(await applier(item, new AbortController().signal)).toBe("applied");
    expect(state.pickedAt).toBe(5);
  });

  it("waits for an accepted message whose run has not registered yet", async () => {
    const sessionKey = "agent:manager:subagent:a2a-plan";
    const applier = createComposerSessionSettingsApplier({
      getGatewayContext: () => makeContext(),
      loadGatewayModelCatalog: async () => [],
    });
    const item = { id: "item-early", sessionKey, itemKind: "session-settings", patch: { poolId: "g1" } };
    markAcceptPending({ sessionKey, runId: "first-message" });
    expect(await applier(item as unknown as QueuedSessionInput, new AbortController().signal)).toBe("busy");
    clearAcceptPending({ sessionKey, runId: "first-message" });
    expect(await applier(item as unknown as QueuedSessionInput, new AbortController().signal)).toBe("applied");
  });

  it("refuses a queued patch that states who chose a pinned account, and writes nothing", async () => {
    const before = structuredClone(state.entry);
    const applier = createComposerSessionSettingsApplier({
      getGatewayContext: () => makeContext(),
      loadGatewayModelCatalog: async () => [],
    });
    const item = {
      id: "item-2",
      sessionKey: "agent:manager:subagent:a2a-plan",
      itemKind: "session-settings",
      patch: { model: "anthropic/claude-fable-5-2@anthropic:d1", accountPinSource: "spawn" },
    } as unknown as QueuedSessionInput;

    const outcome = await applier(item, new AbortController().signal);
    expect(outcome).toEqual({ failed: ACCOUNT_PIN_SOURCE_NOT_STATED });
    expect(state.broadcasts).toHaveLength(0);
    expect(state.entry).toEqual(before);
  });
});
