import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import { setProviderExtensionInstalledStateResolver } from "../../canon/provider-extension-installed.js";
import type { RespondFn } from "./types.js";

/**
 * `chat.compact` is "Compact now": one call on the compaction service
 * (agents/compaction-request.ts), answered as soon as the request is placed,
 * since a compaction can take minutes. What the service does is its own
 * tests'; here, what the method answers and what it hands the service.
 */

const requestSessionCompaction = vi.hoisted(() => vi.fn());
vi.mock("../../agents/compaction-request.js", () => ({
  requestSessionCompaction,
  liveSessionCompactionDeps: (own: Record<string, unknown>) => ({ live: true, ...own }),
}));

const loadSessionEntry = vi.hoisted(() => vi.fn());
vi.mock("../session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../session-utils.js")>()),
  loadSessionEntry,
}));

const compactEmbeddedPiSession = vi.hoisted(() => vi.fn());
vi.mock("../../agents/pi-embedded.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/pi-embedded.js")>()),
  compactEmbeddedPiSession,
}));

const accounts = vi.hoisted(() => ({
  store: { version: 1, profiles: {} } as import("../../agents/auth-profiles/types.js").AuthProfileStore,
  order: ["anthropic:d2", "anthropic:d4"],
  cooled: [] as string[],
}));
vi.mock("../../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles.js")>()),
  ensureAuthProfileStore: () => accounts.store,
}));
vi.mock("../../agents/auth-profiles/order.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/order.js")>()),
  resolveAuthProfileOrder: () => accounts.order,
}));
vi.mock("../../agents/auth-profiles/usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/usage.js")>()),
  isProfileInCooldown: (_store: unknown, profileId: string) => accounts.cooled.includes(profileId),
}));

const { chatCompactHandlers } = await import("./chat-compact.js");

const SESSION_KEY = "agent:main:aa:chat";

async function call(params: Record<string, unknown>, client: import("./types.js").GatewayClient | null = null) {
  const respond = vi.fn();
  await chatCompactHandlers["chat.compact"]({
    params,
    respond: respond as unknown as RespondFn,
    req: { id: "chat-compact-test" } as never,
    client,
    isWebchatConnect: () => false,
    context: {} as never,
  });
  return respond;
}

beforeEach(() => {
  vi.clearAllMocks();
  accounts.store = { version: 1, profiles: {} };
  accounts.order = ["anthropic:d2", "anthropic:d4"];
  accounts.cooled = [];
  loadSessionEntry.mockReturnValue({
    cfg: {},
    storePath: "/tmp/player-one-chat-compact/sessions.json",
    store: {},
    entry: { sessionId: "session-1", updatedAt: 1 },
    canonicalKey: SESSION_KEY,
    legacyKey: undefined,
  });
});

describe("chat.compact", () => {
  it("refuses a request without a session key, or with a field it does not take", async () => {
    for (const params of [{}, { sessionKey: " " }, { sessionKey: SESSION_KEY, maxLines: 3 }]) {
      const respond = await call(params);
      expect(respond).toHaveBeenCalledWith(false, undefined, expect.objectContaining({ code: "INVALID_REQUEST" }));
    }
    expect(requestSessionCompaction).not.toHaveBeenCalled();
  });

  it("answers that nothing was compacted for a session with no transcript", async () => {
    loadSessionEntry.mockReturnValue({
      cfg: {},
      storePath: "/tmp/x",
      store: {},
      entry: undefined,
      canonicalKey: SESSION_KEY,
    });

    const respond = await call({ sessionKey: SESSION_KEY });

    expect(respond).toHaveBeenCalledWith(true, {
      ok: true,
      key: SESSION_KEY,
      status: "not_compacted",
      reason: "no_session",
      benign: true,
    });
    expect(requestSessionCompaction).not.toHaveBeenCalled();
  });

  it("asks the service as the operator, and answers once, as soon as the episode starts", async () => {
    requestSessionCompaction.mockImplementation(async (_request, deps: { onStarted: (id: string) => void }) => {
      deps.onStarted("cmp-1");
      return { status: "compacted", episodeId: "cmp-1", by: "cache_call" };
    });

    const respond = await call({ sessionKey: SESSION_KEY });

    expect(requestSessionCompaction).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKey: SESSION_KEY, sessionId: "session-1", source: "user" }),
      expect.objectContaining({ live: true }),
    );
    expect(respond).toHaveBeenCalledOnce();
    expect(respond).toHaveBeenCalledWith(true, { ok: true, key: SESSION_KEY, status: "started", episodeId: "cmp-1" });
  });

  it("answers with the outcome when the request joins the running turn", async () => {
    requestSessionCompaction.mockResolvedValue({ status: "joined_turn" });

    const respond = await call({ sessionKey: SESSION_KEY });

    expect(respond).toHaveBeenCalledWith(true, { ok: true, key: SESSION_KEY, status: "joined_turn" });
  });

  it("answers a compaction with the fields it always had, without the summary call's usage", async () => {
    requestSessionCompaction.mockResolvedValue({
      status: "compacted",
      episodeId: "cmp-1",
      by: "cache_call",
      tokensAfter: 9_000,
      usage: { input: 1_844, output: 12_373, cacheRead: 697_766, cacheWrite: 0 },
    });

    const respond = await call({ sessionKey: SESSION_KEY });

    expect(respond).toHaveBeenCalledWith(true, {
      ok: true,
      key: SESSION_KEY,
      status: "compacted",
      episodeId: "cmp-1",
      by: "cache_call",
      tokensAfter: 9_000,
    });
  });

  it("runs the separate compactor on the session's own account: its override, else the last request's", async () => {
    compactEmbeddedPiSession.mockResolvedValue({ ok: true, compacted: true });
    requestSessionCompaction.mockResolvedValue({ status: "not_compacted", reason: "x" });
    const lastTurn = {
      sessionId: "session-1",
      turn: {},
      request: {
        startedAt: 1,
        provider: "anthropic",
        model: "claude-x",
        authProfileId: "anthropic:d2",
        promptTokens: 5,
      },
    };
    const operatorAdminClient = {
      connect: { scopes: ["operator.admin"] },
    } as unknown as import("./types.js").GatewayClient;
    const fallbackAccount = async (entry: Record<string, unknown>) => {
      loadSessionEntry.mockReturnValue({
        cfg: {},
        storePath: "/tmp/player-one-chat-compact/sessions.json",
        store: {},
        entry: { sessionId: "session-1", updatedAt: 1, modelProvider: "anthropic", model: "claude-x", ...entry },
        canonicalKey: SESSION_KEY,
        legacyKey: undefined,
      });
      compactEmbeddedPiSession.mockClear();
      await call({ sessionKey: SESSION_KEY }, operatorAdminClient);
      const deps = requestSessionCompaction.mock.calls.at(-1)?.[1] as { fallback: (id: string) => Promise<unknown> };
      const result = await deps.fallback("cmp-2");
      const args = compactEmbeddedPiSession.mock.calls[0]?.[0] as { authProfileId?: string } | undefined;
      return { ran: compactEmbeddedPiSession.mock.calls.length > 0, account: args?.authProfileId, result };
    };

    // A spawned session has no override: before, the compactor took the first free account.
    expect(await fallbackAccount({ lastTurn })).toMatchObject({ ran: true, account: "anthropic:d2" });
    expect(await fallbackAccount({ lastTurn, authProfileOverride: "anthropic:d4" })).toMatchObject({
      ran: true,
      account: "anthropic:d4",
    });
    // No account on record: no cache anywhere, so any account is the session's first.
    expect(await fallbackAccount({})).toMatchObject({ ran: true, account: undefined });

    // A recorded account that can no longer serve (resting, or gone from the order): the compaction is skipped with a
    // reason and never moves to a sibling account (Otto, 24 Nov: compaction never changes account by itself).
    const skipped = { ran: false, result: { ok: false, compacted: false, reason: "account_unavailable" } };
    accounts.cooled = ["anthropic:d2"];
    expect(await fallbackAccount({ lastTurn })).toMatchObject(skipped);
    accounts.cooled = [];
    accounts.order = ["anthropic:d4"];
    expect(await fallbackAccount({ lastTurn })).toMatchObject(skipped);
    // An invalid override (gone or out of order) falls back to {} on the operator's own turn so the compactor can pick.
    expect(await fallbackAccount({ lastTurn, authProfileOverride: "anthropic:gone" })).toMatchObject({
      ran: true,
      account: undefined,
    });
    accounts.order = ["anthropic:d2", "anthropic:d4"];
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "enforces the 'Let my agents use it' switch for non-operator connections while allowing operator.admin",
    async () => {
      compactEmbeddedPiSession.mockResolvedValue({ ok: true, compacted: true });
      requestSessionCompaction.mockResolvedValue({ status: "not_compacted", reason: "x" });
      accounts.store = {
        version: 1,
        profiles: {
          "anthropic:d2": { type: "oauth", provider: "anthropic", access: "tok-d2", refresh: "ref-d2", expires: 9e12 }, // secret-scan-ok: inert fixture
          "anthropic:d4": { type: "oauth", provider: "anthropic", access: "tok-d4", refresh: "ref-d4", expires: 9e12 }, // secret-scan-ok: inert fixture
        },
        agentUse: {
          "anthropic:d2": { allowed: false, by: "operator", at: "2026-11-27T00:00:00.000Z" },
        },
      };
      const lastTurn = {
        sessionId: "session-1",
        turn: {},
        request: {
          startedAt: 1,
          provider: "anthropic",
          model: "claude-x",
          authProfileId: "anthropic:d2",
          promptTokens: 5,
        },
      };
      const runFallback = async (entry: Record<string, unknown>, client: import("./types.js").GatewayClient | null) => {
        loadSessionEntry.mockReturnValue({
          cfg: {},
          storePath: "/tmp/player-one-chat-compact/sessions.json",
          store: {},
          entry: { sessionId: "session-1", updatedAt: 1, modelProvider: "anthropic", model: "claude-x", ...entry },
          canonicalKey: SESSION_KEY,
          legacyKey: undefined,
        });
        compactEmbeddedPiSession.mockClear();
        await call({ sessionKey: SESSION_KEY }, client);
        const deps = requestSessionCompaction.mock.calls.at(-1)?.[1] as { fallback: (id: string) => Promise<unknown> };
        const result = await deps.fallback("cmp-3");
        const args = compactEmbeddedPiSession.mock.calls[0]?.[0] as { authProfileId?: string } | undefined;
        return { ran: compactEmbeddedPiSession.mock.calls.length > 0, account: args?.authProfileId, result };
      };

      const internalWriteClient = {
        connect: { scopes: ["operator.write"] },
      } as unknown as import("./types.js").GatewayClient;
      const operatorAdminClient = {
        connect: { scopes: ["operator.admin"] },
      } as unknown as import("./types.js").GatewayClient;
      const skipped = { ran: false, result: { ok: false, compacted: false, reason: "account_unavailable" } };

      // Non-operator (internal operator.write) cannot compact on an off-for-agents account (recorded or override),
      // skips on an invalid override, and for an unplaced session always names the first ready allowed account (never undefined).
      expect(await runFallback({ lastTurn }, internalWriteClient)).toMatchObject(skipped);
      expect(await runFallback({ authProfileOverride: "anthropic:d2" }, internalWriteClient)).toMatchObject(skipped);
      expect(await runFallback({ authProfileOverride: "anthropic:gone" }, internalWriteClient)).toMatchObject(skipped);
      expect(await runFallback({}, internalWriteClient)).toMatchObject({ ran: true, account: "anthropic:d4" });

      // Operator's own UI connection (operator.admin) may compact on their off-for-agents account.
      expect(await runFallback({ lastTurn }, operatorAdminClient)).toMatchObject({
        ran: true,
        account: "anthropic:d2",
      });
      expect(await runFallback({ authProfileOverride: "anthropic:d2" }, operatorAdminClient)).toMatchObject({
        ran: true,
        account: "anthropic:d2",
      });

      // T-1207: the compaction's keys are judged by the same turn as its account pick. The operator's own Compact now is
      // inside, so an account off for other people's use serves it; any other caller is an unknown turn (outside).
      const turnOf = async (client: import("./types.js").GatewayClient) => {
        await runFallback({}, client);
        return (compactEmbeddedPiSession.mock.calls[0]?.[0] as { turnContext?: unknown } | undefined)?.turnContext;
      };
      expect(await turnOf(operatorAdminClient)).toEqual({ unattended: false, outside: false });
      expect(await turnOf(internalWriteClient)).toEqual({ unattended: false, outside: true });
    },
  );

  it("threads confirmedPins from the pre-compaction check into the separate compactor fallback", async () => {
    compactEmbeddedPiSession.mockResolvedValue({ ok: true, compacted: true });
    requestSessionCompaction.mockResolvedValue({ status: "compacted", episodeId: "cmp-pins", by: "compactor" });
    const operatorAdminClient = {
      connect: { scopes: ["operator.admin"] },
    } as unknown as import("./types.js").GatewayClient;

    await call({ sessionKey: SESSION_KEY }, operatorAdminClient);

    const deps = requestSessionCompaction.mock.calls.at(-1)?.[1] as {
      fallback: (id: string, opts?: { confirmedPins?: readonly string[] }) => Promise<unknown>;
    };
    await deps.fallback("cmp-pins", { confirmedPins: ["text:p1", "file:p2"] });

    expect(compactEmbeddedPiSession).toHaveBeenCalledWith(
      expect.objectContaining({
        operationId: "cmp-pins",
        requestSource: "user",
        confirmedPins: ["text:p1", "file:p2"],
      }),
    );
  });

  it("starts no separate compactor in a thread whose parent's picked account can't be checked", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-compact-thread-"));
    const storePath = path.join(dir, "sessions.json");
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        [SESSION_KEY]: {
          sessionId: "parent",
          updatedAt: Date.now(),
          providerOverride: "anthropic",
          modelOverride: "claude-x@anthropic:d2",
        },
      }),
    );
    accounts.store.profiles = {
      "anthropic:d2": { type: "oauth", provider: "anthropic", access: "tok-d2", refresh: "ref-d2", expires: 9e12 }, // secret-scan-ok: inert fixture
      "anthropic:key": { type: "api_key", provider: "anthropic", key: "sk-test" }, // secret-scan-ok: inert fixture
    };
    accounts.order = ["anthropic:key"];
    loadSessionEntry.mockReturnValue({
      cfg: {},
      storePath,
      store: {},
      entry: { sessionId: "session-1", updatedAt: 1, modelProvider: "anthropic", model: "claude-x" },
      canonicalKey: `${SESSION_KEY}:thread:7`,
      legacyKey: undefined,
    });
    let made: { ok: boolean; reason?: string } | undefined;
    requestSessionCompaction.mockImplementation(async (_request, deps) => {
      made = await deps.fallback("cmp-1");
      return { status: "not_compacted", episodeId: "cmp-1", reason: made?.reason ?? "none" };
    });
    setProviderExtensionInstalledStateResolver((_provider, credType) =>
      credType === undefined || credType === "api_key" ? "installed" : "unknown",
    );
    try {
      await call({ sessionKey: `${SESSION_KEY}:thread:7` });
      expect(made).toMatchObject({ ok: false, reason: "account_unavailable" });
      expect(compactEmbeddedPiSession).not.toHaveBeenCalled();
    } finally {
      setProviderExtensionInstalledStateResolver(undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
