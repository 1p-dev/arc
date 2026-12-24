import { beforeEach, describe, expect, it, vi } from "vitest";
import type { QueuedSessionInput } from "../../agents/session-input/types.js";
import { ACCOUNT_PIN_SOURCE_NOT_STATED } from "../../config/sessions/account-pin-source.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { GatewayRequestContext } from "./types.js";

const state = vi.hoisted(() => ({
  broadcasts: [] as Array<{ event: string; payload: Record<string, unknown> }>,
  entry: {
    sessionId: "sess-queued-switch",
    updatedAt: 1,
    providerOverride: "anthropic",
    modelOverride: "claude-fable-5-2",
    thinkingLevel: "high",
    fastMode: true,
  } as SessionEntry,
}));

vi.mock("../../agents/pi-embedded-runner/runs.js", () => ({
  isEmbeddedPiRunActive: () => false,
}));

vi.mock("../../acp/control-plane/manager.js", () => ({
  getAcpSessionManager: () => ({ hasRunningTurn: () => false }),
}));

vi.mock("../../config/config.js", () => ({
  loadConfig: () => ({ session: { mainKey: "main" } }),
}));

vi.mock("../../config/sessions.js", () => ({
  updateSessionStoreKeys: async (params: { mutate: (store: Record<string, SessionEntry>) => Promise<unknown> }) => {
    const store: Record<string, SessionEntry> = {
      "agent:manager:subagent:a2a-plan": structuredClone(state.entry),
    };
    return await params.mutate(store);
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

vi.mock("../sessions-patch.js", () => ({
  applySessionsPatchToStore: async (params: {
    store: Record<string, SessionEntry>;
    storeKey: string;
    patch: { model?: string | null };
  }) => {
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
