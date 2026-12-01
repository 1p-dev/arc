import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { GatewayRequestContext } from "./types.js";

// Opening a chat moves its pin: the page reads the chat's pin through the
// activity snapshot (chat.activity, and sessions.messages.open's activity), so a
// chat pinned to a superseded model shows its successor straight away, and one
// pinned to an API key shows the subscription its next turn will run on. The
// row already in hand is rewritten; the store gets one guarded point update,
// off the response, that yields to an operator's pick made in between. The
// operator opened a chat pinned to claude-opus-4-8, which the catalogue
// supersedes to claude-opus-5-5, and the chip still said "Opus 4.8" (2026-09-26).

const state = vi.hoisted(() => ({
  stored: {} as Record<string, SessionEntry>,
  alternative: undefined as { provider: string; model: string } | undefined,
  updates: 0,
  /** Holds the store's locked update back, to put an operator's pick in front of it. */
  gate: Promise.resolve(),
}));

vi.mock("../session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../session-utils.js")>()),
  // Each read hands out a copy of what the store holds, as a real read does.
  loadSessionEntry: (key: string) => ({
    cfg: { session: { mainKey: "main" } },
    storePath: "/tmp/pin-move-on-open/sessions.json",
    entry: state.stored[key] ? structuredClone(state.stored[key]) : undefined,
    canonicalKey: key,
  }),
}));

vi.mock("../../config/sessions/store.runtime.js", () => ({
  updateSessionStoreEntry: async (params: {
    sessionKey: string;
    update: (entry: SessionEntry) => Promise<Partial<SessionEntry> | null>;
  }) => {
    await state.gate;
    const current = state.stored[params.sessionKey];
    const patch = await params.update(current);
    if (patch) {
      state.updates += 1;
      state.stored[params.sessionKey] = { ...current, ...patch };
    }
    return state.stored[params.sessionKey];
  },
  mutateSessionStoreEntry: async (params: {
    sessionKey: string;
    mutate: (entry: SessionEntry | undefined) => SessionEntry | undefined;
  }) => {
    await state.gate;
    const next = params.mutate(state.stored[params.sessionKey]);
    if (next) {
      state.updates += 1;
      state.stored[params.sessionKey] = next;
    }
    return state.stored[params.sessionKey];
  },
}));

// The move's direction is pinned in sessions/subscription-preferred-pin.test.ts; here the plan cannot bill.
vi.mock("../../sessions/pin-move-target.js", () => ({
  pinMoveTargetAllowed: () => true,
  movedPinTargetStillListed: () => true,
}));
vi.mock("../../agents/model-selection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/model-selection.js")>()),
  subscriptionAlternativeFor: (ref: { provider: string; model: string }) =>
    ref.provider === "openai" ? state.alternative : undefined,
}));

const { resolveChatActivitySnapshot } = await import("./chat.js");

function context(): GatewayRequestContext {
  return {
    chatAbortControllers: new Map(),
    loadGatewayModelCatalog: async () => [],
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
  } as unknown as GatewayRequestContext;
}

function pinned(provider: string, model: string): SessionEntry {
  return {
    sessionId: "session-pin",
    updatedAt: 1,
    sessionFile: "/tmp/pin-move-on-open/none.jsonl",
    playerOneSessionVersion: 1,
    providerOverride: provider,
    modelOverride: model,
  } as SessionEntry;
}

beforeEach(() => {
  state.stored = {};
  state.alternative = undefined;
  state.updates = 0;
  state.gate = Promise.resolve();
});

describe("opening a chat brings its pin up to date", () => {
  it("shows a superseded pin as its successor at once, and persists it once", async () => {
    const key = "agent:main:aa:opus-4-8-open";
    state.stored[key] = pinned("anthropic", "claude-opus-4-8");

    const opened = await resolveChatActivitySnapshot(key, context());
    expect(opened.providerOverride).toBe("anthropic");
    expect(opened.modelOverride).toBe("claude-opus-5-5");

    await vi.waitFor(() => expect(state.stored[key].modelOverride).toBe("claude-opus-5-5"));
    expect(state.updates).toBe(1);

    // Opened again: the stored row already names the successor, so nothing more is written.
    const reopened = await resolveChatActivitySnapshot(key, context());
    expect(reopened.modelOverride).toBe("claude-opus-5-5");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.updates).toBe(1);
  });

  it("leaves an operator's pick made before the move lands", async () => {
    const key = "agent:main:aa:opus-4-8-picked";
    state.stored[key] = pinned("anthropic", "claude-opus-4-8");
    let release!: () => void;
    state.gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const opened = await resolveChatActivitySnapshot(key, context());
    expect(opened.modelOverride).toBe("claude-opus-5-5");
    // The operator picks another model before the store's locked update runs.
    state.stored[key] = pinned("openai-codex", "gpt-6-sol");
    release();

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.stored[key].providerOverride).toBe("openai-codex");
    expect(state.stored[key].modelOverride).toBe("gpt-6-sol");
    expect(state.updates).toBe(0);
  });

  it("shows an API-key pin as the subscription its next turn runs on, and persists it", async () => {
    const key = "agent:main:aa:api-pin-open";
    state.stored[key] = { ...pinned("openai", "gpt-6-sol"), authProfileOverride: "openai:default" } as SessionEntry;
    state.alternative = { provider: "openai-codex", model: "gpt-6-sol" };

    const opened = await resolveChatActivitySnapshot(key, context());
    expect(opened.providerOverride).toBe("openai-codex");
    expect(opened.modelOverride).toBe("gpt-6-sol");

    await vi.waitFor(() => expect(state.stored[key].providerOverride).toBe("openai-codex"));
    expect(state.stored[key].authProfileOverride).toBeUndefined();
    expect(state.updates).toBe(1);
  });

  it("reports a current pin, and an unpinned chat, as stored and writes nothing", async () => {
    const key = "agent:main:aa:current-pin";
    state.stored[key] = pinned("anthropic", "claude-opus-5-5");
    expect((await resolveChatActivitySnapshot(key, context())).modelOverride).toBe("claude-opus-5-5");
    state.stored["agent:main:aa:unpinned"] = {
      sessionId: "s",
      updatedAt: 1,
      playerOneSessionVersion: 1,
    } as SessionEntry;
    expect((await resolveChatActivitySnapshot("agent:main:aa:unpinned", context())).modelOverride).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.updates).toBe(0);
  });

  it("upgrades a legacy chat to the current session version alongside its pin move, keeping both", async () => {
    const key = "agent:main:aa:legacy-opus-4-8";
    const { playerOneSessionVersion: _dropped, ...legacy } = pinned("anthropic", "claude-opus-4-8");
    state.stored[key] = legacy as SessionEntry;

    const opened = await resolveChatActivitySnapshot(key, context());
    expect(opened.modelOverride).toBe("claude-opus-5-5");

    await vi.waitFor(() => {
      expect(state.stored[key].playerOneSessionVersion).toBe(1);
      expect(state.stored[key].modelOverride).toBe("claude-opus-5-5");
    });
    // Two point updates, one per fact, each over what the other left.
    expect(state.updates).toBe(2);

    await resolveChatActivitySnapshot(key, context());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.updates).toBe(2);
  });

  it("skips ACP harness sessions so providerOverride/modelOverride never drift from acp.runtimeOptions.model", async () => {
    const supersededKey = "agent:robin:acp:superseded-pin";
    state.stored[supersededKey] = {
      ...pinned("anthropic", "claude-opus-4-8"),
      acp: {
        backend: "acpx",
        agent: "claude",
        runtimeSessionName: `${supersededKey}:runtime`,
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1,
        runtimeOptions: { model: "anthropic/claude-opus-4-8" },
      },
    } as SessionEntry;

    const apiPinSessionKey = "agent:robin:acp:api-pin";
    state.stored[apiPinSessionKey] = {
      ...pinned("openai", "gpt-6-sol"),
      acp: {
        backend: "acpx",
        agent: "codex",
        runtimeSessionName: `${apiPinSessionKey}:runtime`,
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1,
        runtimeOptions: { model: "openai/gpt-6-sol" },
      },
    } as SessionEntry;
    state.alternative = { provider: "openai-codex", model: "gpt-6-sol" };

    const supersededOpen = await resolveChatActivitySnapshot(supersededKey, context());
    expect(supersededOpen.providerOverride).toBe("anthropic");
    expect(supersededOpen.modelOverride).toBe("claude-opus-4-8");

    const apiOpen = await resolveChatActivitySnapshot(apiPinSessionKey, context());
    expect(apiOpen.providerOverride).toBe("openai");
    expect(apiOpen.modelOverride).toBe("gpt-6-sol");

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.stored[supersededKey].modelOverride).toBe("claude-opus-4-8");
    expect(state.stored[apiPinSessionKey].providerOverride).toBe("openai");
    expect(state.updates).toBe(0);
  });
});
