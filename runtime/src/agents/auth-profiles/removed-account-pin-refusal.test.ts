/**
 * User-pinned chats refuse with `account_removed` when their account has a `removed_accounts` record
 * (single-store mode), keep the pin intact, and never walk the model-fallback chain or promote a new model.
 *
 * Boundary: only a removed account (with a removal record) stops a pinned chat; cooling, usage limits,
 * `connection_unreachable`, missing accounts without a record, and auto pins all behave as before.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFollowupRunner } from "../../auto-reply/reply/followup-runner.js";
import type { TypingController } from "../../auto-reply/reply/typing.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { resolveCompactionAccount } from "../compaction-account.js";
import { FailoverError } from "../failover-error.js";
import { getApiKeyForModel } from "../model-auth.js";
import { isModelFallbackFailureError, presentTerminalModelFailure } from "../model-fallback-failure.js";
import { runWithModelFallback, shouldPromoteFallback } from "../model-fallback.js";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "../providers/virtual-account-adapter.js";
import { cleanRoutingOfAccountsNotInStore } from "../routing/removed-account-entries.js";
import { formatRemovedPinnedAccountRefusal, REMOVED_ACCOUNT_ERROR_CODE } from "../routing/removed-account-refusal.js";
import { readRemovedAccounts, recordRemovedAccounts } from "../routing/removed-accounts.js";
import { readRoutingTable, setRoutingDbPathForTests, writeRoutingTable } from "../routing/store.js";
import { recheckAuthSingleStoreEnabled } from "./paths.js";
import { deleteAuthProfile, upsertAuthProfileWithLock } from "./profiles.js";
import { selectAuthProfile } from "./select.js";
import { clearSessionAuthProfileOverride, resolveSessionAuthProfileOverride } from "./session-override.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  saveAuthProfileStore,
  updateAuthProfileStoreWithLock,
} from "./store.js";
import type { AuthProfileStore } from "./types.js";
import { upsertAuthProfileWithLock as upsertAuthProfileWithLockDirect } from "./upsert-with-lock.js";

vi.mock("../models-config.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../models-config.js")>();
  return {
    ...mod,
    ensurePlayerOneModelsJson: vi.fn(async () => ({ wrote: false })),
  };
});

vi.mock("../../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: vi.fn(() => undefined),
}));

vi.mock("../../context-engine/index.js", () => ({
  ensureContextEnginesInitialized: vi.fn(),
  resolveContextEngine: vi.fn(async () => ({
    dispose: async () => undefined,
  })),
}));

vi.mock("../runtime-plugins.js", () => ({
  ensureRuntimePluginsLoaded: vi.fn(),
}));

vi.mock("../../plugins/provider-runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../plugins/provider-runtime.js")>();
  return {
    ...actual,
    prepareProviderRuntimeAuth: vi.fn(async () => undefined),
    resolveProviderCapabilitiesWithPlugin: vi.fn(() => undefined),
    readProviderPlacementProfileWithPlugin: vi.fn(() => undefined),
  };
});

vi.mock("../pi-embedded-runner/model.js", () => ({
  resolveModelAsync: async (provider: string, modelId: string) => ({
    model: {
      id: modelId,
      name: modelId,
      api: "anthropic-messages",
      provider,
      baseUrl: `https://example.com/${provider}`,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 4096,
    },
    error: undefined,
    authStorage: { setRuntimeApiKey: vi.fn() },
    modelRegistry: {},
  }),
}));

const { runEmbeddedPiAgent } = await import("../pi-embedded-runner/run.js");

const REMOVED_AT = Date.UTC(2026, 11, 21, 10, 0, 0);
const REMOVED_PROFILE = "anthropic:work";
const LIVE_PROFILE = "anthropic:home";
const FALLBACK_PROFILE = "openai:default";

let tempDir = "";
let agentDir = "";
let workspaceDir = "";
let prevHome: string | undefined;
let prevStateDir: string | undefined;
let prevSingleStore: string | undefined;

function writeStore(store: AuthProfileStore): void {
  saveAuthProfileStore(store, agentDir);
  clearRuntimeAuthProfileStoreSnapshots();
}

beforeEach(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "removed-pin-refusal-"));
  agentDir = path.join(tempDir, "agent");
  workspaceDir = path.join(tempDir, "workspace");
  await fsp.mkdir(agentDir, { recursive: true });
  await fsp.mkdir(workspaceDir, { recursive: true });
  prevHome = process.env.HOME;
  prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
  prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  process.env.HOME = tempDir;
  process.env.PLAYER_ONE_STATE_DIR = tempDir;
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "1";
  recheckAuthSingleStoreEnabled();
  setRoutingDbPathForTests(path.join(tempDir, "routing.db"));
  clearRuntimeAuthProfileStoreSnapshots();
});

afterEach(() => {
  clearVirtualAccountAdaptersForTests();
  setRoutingDbPathForTests(null);
  clearRuntimeAuthProfileStoreSnapshots();
  if (prevHome === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = prevHome;
  }
  if (prevStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
  }
  if (prevSingleStore === undefined) {
    delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  } else {
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingleStore;
  }
  recheckAuthSingleStoreEnabled();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("user pin on a removed account stops and asks", () => {
  it("keeps the user pin in session-override, refuses in selectAuthProfile and resolveUsableProfile, and never walks fallback", async () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [LIVE_PROFILE]: { type: "api_key", provider: "anthropic", key: "sk-live" }, // secret-scan-ok
        [FALLBACK_PROFILE]: { type: "api_key", provider: "openai", key: "sk-openai" }, // secret-scan-ok
      },
      order: { anthropic: [LIVE_PROFILE], openai: [FALLBACK_PROFILE] },
    };
    writeStore(store);
    recordRemovedAccounts([REMOVED_PROFILE], "operator", REMOVED_AT);

    // 1. session-override keeps the user pin intact and does not rewrite it to an auto pin.
    const entry: SessionEntry = {
      sessionId: "s-removed",
      updatedAt: Date.now(),
      authProfileOverride: REMOVED_PROFILE,
      authProfileOverrideSource: "user",
    };
    const resolvedOverride = await resolveSessionAuthProfileOverride({
      cfg: {} as PlayerOneConfig,
      provider: "anthropic",
      agentDir,
      sessionEntry: entry,
      sessionStore: { "agent:main:main": entry },
      sessionKey: "agent:main:main",
    });
    expect(resolvedOverride).toBe(REMOVED_PROFILE);
    expect(entry.authProfileOverride).toBe(REMOVED_PROFILE);
    expect(entry.authProfileOverrideSource).toBe("user");

    // 2. selectAuthProfile fails closed instead of picking the live sibling.
    const selected = selectAuthProfile({
      cfg: {} as PlayerOneConfig,
      store,
      provider: "anthropic",
      preferredProfile: REMOVED_PROFILE,
      preferredSource: "user",
      routableFor: "chat",
    });
    expect(selected.profileId).toBeUndefined();
    expect(selected.order).toEqual([]);

    // 3. pi-embedded-runner/run.ts resolveUsableProfile throws FailoverError with code account_removed.
    let runnerError: unknown;
    try {
      await runEmbeddedPiAgent({
        sessionId: "s-removed",
        sessionKey: "agent:main:main",
        sessionFile: path.join(tempDir, "s-removed.jsonl"),
        workspaceDir,
        agentDir,
        config: {} as PlayerOneConfig,
        prompt: "hello",
        provider: "anthropic",
        model: "claude-opus-5-5",
        authProfileId: REMOVED_PROFILE,
        authProfileIdSource: "user",
        timeoutMs: 5_000,
        runId: "run-removed-pin",
      });
    } catch (err) {
      runnerError = err;
    }
    expect(runnerError).toBeInstanceOf(FailoverError);
    const failover = runnerError as FailoverError;
    expect(failover.code).toBe(REMOVED_ACCOUNT_ERROR_CODE);
    expect(failover.reason).toBe("no_usable_account");
    expect(failover.message).toBe(
      "This chat is pinned to Claude, which was removed on 2026-12-21. Nothing else was tried. Pick another account or model for this chat, or reconnect Claude.",
    );

    // 4. model-fallback never walks to fallback candidate and never promotes a new model.
    const tried: string[] = [];
    let fallbackErr: unknown;
    try {
      await runWithModelFallback({
        cfg: {} as PlayerOneConfig,
        provider: "anthropic",
        model: "claude-opus-5-5",
        agentDir,
        namedProfileId: REMOVED_PROFILE,
        fallbacksOverride: ["openai/gpt-5.5"],
        run: async (provider, model) => {
          tried.push(`${provider}/${model}`);
          throw failover;
        },
      });
    } catch (err) {
      fallbackErr = err;
    }
    expect(tried).toEqual([]);
    expect(isModelFallbackFailureError(fallbackErr)).toBe(true);
    if (isModelFallbackFailureError(fallbackErr)) {
      expect(fallbackErr.attempts).toHaveLength(1);
      expect(fallbackErr.attempts[0]?.code).toBe(REMOVED_ACCOUNT_ERROR_CODE);
      expect(shouldPromoteFallback(fallbackErr.attempts)).toBe(false);
      expect(fallbackErr.presentation.title).toBe("Pinned account was removed");
      expect(fallbackErr.presentation.message).toBe(failover.message);
    }

    // 5. Catch-side break: even without namedProfileId pre-check, an account_removed throw stops the walk immediately.
    const triedCatch: string[] = [];
    let catchErr: unknown;
    try {
      await runWithModelFallback({
        cfg: {} as PlayerOneConfig,
        provider: "anthropic",
        model: "claude-opus-5-5",
        fallbacksOverride: ["openai/gpt-5.5"],
        run: async (provider, model) => {
          triedCatch.push(`${provider}/${model}`);
          if (provider === "anthropic") {
            throw failover;
          }
          return "should-never-run";
        },
      });
    } catch (err) {
      catchErr = err;
    }
    expect(triedCatch).toEqual(["anthropic/claude-opus-5-5"]);
    expect(isModelFallbackFailureError(catchErr)).toBe(true);
    if (isModelFallbackFailureError(catchErr)) {
      expect(catchErr.attempts).toHaveLength(1);
      expect(catchErr.attempts[0]?.code).toBe(REMOVED_ACCOUNT_ERROR_CODE);
      expect(shouldPromoteFallback(catchErr.attempts)).toBe(false);
    }
  });

  it("still re-places an auto pin even when the account has a removal record", async () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [LIVE_PROFILE]: { type: "api_key", provider: "anthropic", key: "sk-live" }, // secret-scan-ok
      },
      order: { anthropic: [LIVE_PROFILE] },
    };
    writeStore(store);
    recordRemovedAccounts([REMOVED_PROFILE], "operator", REMOVED_AT);

    const entry: SessionEntry = {
      sessionId: "s-auto",
      updatedAt: Date.now(),
      authProfileOverride: REMOVED_PROFILE,
      authProfileOverrideSource: "auto",
      authProfileOverrideCompactionCount: 0,
    };
    const resolved = await resolveSessionAuthProfileOverride({
      cfg: {} as PlayerOneConfig,
      provider: "anthropic",
      agentDir,
      sessionEntry: entry,
      sessionStore: { "agent:main:auto": entry },
      sessionKey: "agent:main:auto",
    });
    expect(resolved).toBe(LIVE_PROFILE);
    expect(entry.authProfileOverride).toBe(LIVE_PROFILE);
    expect(entry.authProfileOverrideSource).toBe("auto");
  });

  it("behaves as today when a user-pinned account is missing WITHOUT a removal record", async () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [LIVE_PROFILE]: { type: "api_key", provider: "anthropic", key: "sk-live" }, // secret-scan-ok
      },
      order: { anthropic: [LIVE_PROFILE] },
    };
    writeStore(store);
    // Deliberately no recordRemovedAccounts() call.

    const entry: SessionEntry = {
      sessionId: "s-unrecorded",
      updatedAt: Date.now(),
      authProfileOverride: REMOVED_PROFILE,
      authProfileOverrideSource: "user",
    };
    const resolved = await resolveSessionAuthProfileOverride({
      cfg: {} as PlayerOneConfig,
      provider: "anthropic",
      agentDir,
      sessionEntry: entry,
      sessionStore: { "agent:main:unrecorded": entry },
      sessionKey: "agent:main:unrecorded",
    });
    expect(resolved).toBe(LIVE_PROFILE);
    expect(entry.authProfileOverride).toBe(LIVE_PROFILE);
    expect(entry.authProfileOverrideSource).toBe("auto");
  });

  it("clears the removed_accounts row when a removed id is stored again, so a pinned chat runs as normal", async () => {
    writeStore({
      version: 1,
      profiles: {
        [REMOVED_PROFILE]: { type: "api_key", provider: "anthropic", key: "sk-original" }, // secret-scan-ok
        [LIVE_PROFILE]: { type: "api_key", provider: "anthropic", key: "sk-live" }, // secret-scan-ok
      },
      order: { anthropic: [REMOVED_PROFILE, LIVE_PROFILE] },
    });

    const deleted = await deleteAuthProfile({ profileId: REMOVED_PROFILE, agentDir });
    expect(deleted.status).toBe("deleted");
    expect(readRemovedAccounts().has(REMOVED_PROFILE)).toBe(true);

    const readdedStore = await upsertAuthProfileWithLock({
      profileId: REMOVED_PROFILE,
      credential: { type: "api_key", provider: "anthropic", key: "sk-readded" }, // secret-scan-ok
      agentDir,
    });
    expect(readdedStore).not.toBeNull();
    expect(readRemovedAccounts().has(REMOVED_PROFILE)).toBe(false);

    // A chat pinned to the re-added id keeps its pin and runs normally without refusal.
    const pinnedEntry: SessionEntry = {
      sessionId: "s-readded-normal",
      updatedAt: Date.now(),
      authProfileOverride: REMOVED_PROFILE,
      authProfileOverrideSource: "user",
    };
    const resolvedPinned = await resolveSessionAuthProfileOverride({
      cfg: {} as PlayerOneConfig,
      provider: "anthropic",
      agentDir,
      sessionEntry: pinnedEntry,
      sessionStore: { "agent:main:readded-normal": pinnedEntry },
      sessionKey: "agent:main:readded-normal",
    });
    expect(resolvedPinned).toBe(REMOVED_PROFILE);
    expect(pinnedEntry.authProfileOverride).toBe(REMOVED_PROFILE);

    const selected = selectAuthProfile({
      cfg: {} as PlayerOneConfig,
      store: readdedStore!,
      provider: "anthropic",
      preferredProfile: REMOVED_PROFILE,
      preferredSource: "user",
      routableFor: "chat",
    });
    expect(selected.profileId).toBe(REMOVED_PROFILE);

    const ran = await runWithModelFallback({
      cfg: {} as PlayerOneConfig,
      provider: "anthropic",
      model: "claude-opus-5-5",
      agentDir,
      namedProfileId: REMOVED_PROFILE,
      fallbacksOverride: ["openai/gpt-5.5"],
      run: async (provider, model) => `ok:${provider}/${model}`,
    });
    expect(ran.result).toBe("ok:anthropic/claude-opus-5-5");

    // If the account later disappears without a removal (e.g. external strip), it behaves as missing, not removed.
    writeStore({
      version: 1,
      profiles: {
        [LIVE_PROFILE]: { type: "api_key", provider: "anthropic", key: "sk-live" }, // secret-scan-ok
      },
      order: { anthropic: [LIVE_PROFILE] },
    });
    const strippedEntry: SessionEntry = {
      sessionId: "s-readded-then-stripped",
      updatedAt: Date.now(),
      authProfileOverride: REMOVED_PROFILE,
      authProfileOverrideSource: "user",
    };
    const resolvedStripped = await resolveSessionAuthProfileOverride({
      cfg: {} as PlayerOneConfig,
      provider: "anthropic",
      agentDir,
      sessionEntry: strippedEntry,
      sessionStore: { "agent:main:readded": strippedEntry },
      sessionKey: "agent:main:readded",
    });
    expect(resolvedStripped).toBe(LIVE_PROFILE);
    expect(strippedEntry.authProfileOverride).toBe(LIVE_PROFILE);
  });

  it("clears a removed router via id when written back via updateAuthProfileStoreWithLock, so a later sync blip neither refuses nor strips it", async () => {
    const viaId = "anthropic:via:cliproxy:a1";
    recordRemovedAccounts([viaId], "operator", REMOVED_AT);
    expect(readRemovedAccounts().has(viaId)).toBe(true);

    // Simulate router sync writing the virtual account back directly inside updateAuthProfileStoreWithLock.
    await updateAuthProfileStoreWithLock({
      agentDir,
      updater: (store) => {
        store.profiles[viaId] = {
          type: "api_key",
          provider: "anthropic",
          key: "router-key", // secret-scan-ok
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a1",
            ref: "claude-a1.json",
            label: "CLIProxyAPI",
          },
        };
        store.profiles[LIVE_PROFILE] = { type: "api_key", provider: "anthropic", key: "sk-live" }; // secret-scan-ok
        return true;
      },
    });
    expect(readRemovedAccounts().has(viaId)).toBe(false);

    // Later a sync blip removes viaId without recording a removal.
    await updateAuthProfileStoreWithLock({
      agentDir,
      updater: (store) => {
        delete store.profiles[viaId];
        return true;
      },
    });

    // Boot pass leaves routing entries naming viaId alone (no removal record).
    writeRoutingTable({
      default: { models: ["anthropic/claude-opus-5-5", `anthropic/claude-opus-5-5@${viaId}`] },
    });
    const cleaned = await cleanRoutingOfAccountsNotInStore(new Set([LIVE_PROFILE]));
    expect(cleaned).toBeUndefined();
    expect(readRoutingTable().default).toEqual({
      models: ["anthropic/claude-opus-5-5", `anthropic/claude-opus-5-5@${viaId}`],
    });

    // Pinned chat on viaId behaves as missing-without-record (re-placed, never refused with account_removed).
    const entry: SessionEntry = {
      sessionId: "s-via-blip",
      updatedAt: Date.now(),
      authProfileOverride: viaId,
      authProfileOverrideSource: "user",
    };
    const resolved = await resolveSessionAuthProfileOverride({
      cfg: {} as PlayerOneConfig,
      provider: "anthropic",
      agentDir,
      sessionEntry: entry,
      sessionStore: { "agent:main:via-blip": entry },
      sessionKey: "agent:main:via-blip",
    });
    expect(resolved).toBe(LIVE_PROFILE);
  });

  it("clears the removed_accounts row when stored via upsert-with-lock.ts directly", async () => {
    const directId = "anthropic:readded-direct";
    recordRemovedAccounts([directId], "operator", REMOVED_AT);
    expect(readRemovedAccounts().has(directId)).toBe(true);

    const updated = await upsertAuthProfileWithLockDirect({
      profileId: directId,
      credential: { type: "api_key", provider: "anthropic", key: "sk-direct" }, // secret-scan-ok
      agentDir,
    });
    expect(updated).not.toBeNull();
    expect(readRemovedAccounts().has(directId)).toBe(false);
  });

  it("leaves a removed user pin untouched when a run uses another provider's model", async () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [FALLBACK_PROFILE]: { type: "api_key", provider: "openai", key: "sk-openai" }, // secret-scan-ok
      },
      order: { openai: [FALLBACK_PROFILE] },
    };
    writeStore(store);
    recordRemovedAccounts([REMOVED_PROFILE], "operator", REMOVED_AT);

    const entry: SessionEntry = {
      sessionId: "s-other-provider-run",
      updatedAt: Date.now(),
      authProfileOverride: REMOVED_PROFILE,
      authProfileOverrideSource: "user",
    };
    const resolved = await resolveSessionAuthProfileOverride({
      cfg: {} as PlayerOneConfig,
      provider: "openai",
      agentDir,
      sessionEntry: entry,
      sessionStore: { "agent:main:moved": entry },
      sessionKey: "agent:main:moved",
    });
    expect(resolved).toBe(FALLBACK_PROFILE);
    expect(entry.authProfileOverride).toBe(REMOVED_PROFILE);
    expect(entry.authProfileOverrideSource).toBe("user");

    // Direct call to clearSessionAuthProfileOverride also refuses to erase a removed direct user pin.
    await clearSessionAuthProfileOverride({
      sessionEntry: entry,
      sessionStore: { "agent:main:moved": entry },
      sessionKey: "agent:main:moved",
      agentDir,
      store,
      model: { provider: "openai" },
    });
    expect(entry.authProfileOverride).toBe(REMOVED_PROFILE);
    expect(entry.authProfileOverrideSource).toBe("user");
    expect(entry.repinNotice).toBeUndefined();
  });

  it("stops on a removed direct pin even when the chat is too long for the pinned model's context window", async () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [LIVE_PROFILE]: { type: "api_key", provider: "anthropic", key: "sk-live" }, // secret-scan-ok
        [FALLBACK_PROFILE]: { type: "api_key", provider: "openai", key: "sk-openai" }, // secret-scan-ok
      },
      order: { anthropic: [LIVE_PROFILE], openai: [FALLBACK_PROFILE] },
    };
    writeStore(store);
    recordRemovedAccounts([REMOVED_PROFILE], "operator", REMOVED_AT);

    const tried: string[] = [];
    let caught: unknown;
    try {
      await runWithModelFallback({
        cfg: {
          models: {
            providers: {
              anthropic: {
                models: [{ id: "claude-opus-5-5", contextWindow: 8_000 }],
              },
              openai: {
                models: [{ id: "gpt-5.5", contextWindow: 1_000_000 }],
              },
            },
          },
        } as unknown as PlayerOneConfig,
        provider: "anthropic",
        model: "claude-opus-5-5",
        agentDir,
        namedProfileId: REMOVED_PROFILE,
        fallbacksOverride: ["openai/gpt-5.5"],
        sessionInputTokens: 500_000,
        run: async (provider, model) => {
          tried.push(`${provider}/${model}`);
          return "should-never-run";
        },
      });
    } catch (err) {
      caught = err;
    }

    expect(tried).toEqual([]);
    expect(isModelFallbackFailureError(caught)).toBe(true);
    if (isModelFallbackFailureError(caught)) {
      expect(caught.attempts).toHaveLength(1);
      expect(caught.attempts[0]?.code).toBe(REMOVED_ACCOUNT_ERROR_CODE);
    }
  });

  it("refuses in getApiKeyForModel on an explicit removed direct profile with neutral wording and no fallback", async () => {
    const emailProfile = "anthropic:alice@example.com";
    writeStore({
      version: 1,
      profiles: {
        [LIVE_PROFILE]: { type: "api_key", provider: "anthropic", key: "sk-live" }, // secret-scan-ok
      },
      order: { anthropic: [LIVE_PROFILE] },
    });
    recordRemovedAccounts([emailProfile], "operator", REMOVED_AT);

    let caught: unknown;
    try {
      await getApiKeyForModel({
        model: {
          id: "claude-opus-5-5",
          name: "Claude Opus 5.5",
          api: "anthropic-messages",
          provider: "anthropic",
          baseUrl: "https://api.anthropic.com",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 200_000,
          maxTokens: 8_192,
        },
        cfg: {} as PlayerOneConfig,
        profileId: emailProfile,
        agentDir,
        routableFor: "chat",
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(FailoverError);
    if (caught instanceof FailoverError) {
      expect(caught.code).toBe(REMOVED_ACCOUNT_ERROR_CODE);
      expect(caught.message).toContain("Claude");
      expect(caught.message).toContain("2026-12-21");
      expect(caught.message).not.toContain("alice@example.com");
      expect(caught.message).not.toContain(emailProfile);
    }
  });

  it("skips /compact instead of switching to another account when the chat has a removed direct user pin", () => {
    writeStore({
      version: 1,
      profiles: {
        [LIVE_PROFILE]: { type: "api_key", provider: "anthropic", key: "sk-live" }, // secret-scan-ok
      },
      order: { anthropic: [LIVE_PROFILE] },
    });
    recordRemovedAccounts([REMOVED_PROFILE], "operator", REMOVED_AT);

    const decisionAuth = resolveCompactionAccount({
      cfg: {} as PlayerOneConfig,
      agentDir,
      provider: "anthropic",
      entry: {
        sessionId: "s-compact",
        updatedAt: Date.now(),
        authProfileOverride: REMOVED_PROFILE,
        authProfileOverrideSource: "user",
      },
      personsOwnChat: true,
    });
    expect(decisionAuth).toEqual({ skip: "account_unavailable" });

    const decisionModelAt = resolveCompactionAccount({
      cfg: {} as PlayerOneConfig,
      agentDir,
      provider: "anthropic",
      entry: {
        sessionId: "s-compact-at",
        updatedAt: Date.now(),
        providerOverride: "anthropic",
        modelOverride: `claude-opus-5-5@${REMOVED_PROFILE}`,
      },
      personsOwnChat: true,
    });
    expect(decisionModelAt).toEqual({ skip: "account_unavailable" });
  });

  it("keeps cooldown and usage-limit failover unchanged for a user pin on a present account", async () => {
    const future = Date.now() + 30 * 60_000;
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [REMOVED_PROFILE]: { type: "api_key", provider: "anthropic", key: "sk-cooling" }, // secret-scan-ok
        [LIVE_PROFILE]: { type: "api_key", provider: "anthropic", key: "sk-live" }, // secret-scan-ok
        [FALLBACK_PROFILE]: { type: "api_key", provider: "openai", key: "sk-openai" }, // secret-scan-ok
      },
      order: { anthropic: [REMOVED_PROFILE, LIVE_PROFILE], openai: [FALLBACK_PROFILE] },
      usageStats: {
        [REMOVED_PROFILE]: { usageCooldownUntil: future, usageCooldownReason: "5h-limit" },
      },
    };
    writeStore(store);

    // Same-provider healthy sibling still takes over when the user pin is at its limit.
    const selected = selectAuthProfile({
      cfg: {} as PlayerOneConfig,
      store,
      provider: "anthropic",
      preferredProfile: REMOVED_PROFILE,
      preferredSource: "user",
      routableFor: "chat",
    });
    expect(selected.profileId).toBe(LIVE_PROFILE);
    expect(selected.yieldedFromPin).toBe(REMOVED_PROFILE);

    // When all accounts of the primary provider are in cooldown, model-fallback still walks to the fallback model.
    const allCooledStore: AuthProfileStore = {
      ...store,
      usageStats: {
        [REMOVED_PROFILE]: { usageCooldownUntil: future, usageCooldownReason: "5h-limit" },
        [LIVE_PROFILE]: { usageCooldownUntil: future, usageCooldownReason: "5h-limit" },
      },
    };
    writeStore(allCooledStore);
    const tried: string[] = [];
    const result = await runWithModelFallback({
      cfg: {} as PlayerOneConfig,
      provider: "anthropic",
      model: "claude-opus-5-5",
      agentDir,
      namedProfileId: REMOVED_PROFILE,
      fallbacksOverride: ["openai/gpt-5.5"],
      run: async (provider, model) => {
        tried.push(`${provider}/${model}`);
        if (provider === "anthropic") {
          throw new FailoverError("router connection unreachable", {
            reason: "overloaded",
            code: "connection_unreachable",
            provider,
            model,
          });
        }
        return `ok:${provider}/${model}`;
      },
    });
    expect(result.result).toBe("ok:openai/gpt-5.5");
    expect(tried).toContain("openai/gpt-5.5");
  });

  it("keeps connection_unreachable failover unchanged for a user pin on a present router account", async () => {
    const viaProfile = "anthropic:via:cliproxy:a1";
    const future = Date.now() + 10 * 60_000;
    registerVirtualAccountAdapter({
      id: "cliproxy",
      connectionHealth: () => ({ healthy: false, until: future, reason: "connection_unreachable" }),
    } as never);
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [viaProfile]: {
          type: "api_key",
          provider: "anthropic",
          key: "router-key", // secret-scan-ok
          servedModels: ["claude-opus-5-5"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a1",
            ref: "claude-a1.json",
            label: "CLIProxyAPI",
          },
        },
        [FALLBACK_PROFILE]: { type: "api_key", provider: "openai", key: "sk-openai" }, // secret-scan-ok
      },
      order: { anthropic: [viaProfile], openai: [FALLBACK_PROFILE] },
    };
    writeStore(store);

    const tried: string[] = [];
    const result = await runWithModelFallback({
      cfg: {} as PlayerOneConfig,
      provider: "anthropic",
      model: "claude-opus-5-5",
      agentDir,
      namedProfileId: viaProfile,
      fallbacksOverride: ["openai/gpt-5.5"],
      run: async (provider, model) => {
        tried.push(`${provider}/${model}`);
        if (provider === "anthropic") {
          throw new FailoverError("router connection unreachable", {
            reason: "overloaded",
            code: "connection_unreachable",
            provider,
            model,
          });
        }
        return `ok:${provider}/${model}`;
      },
    });
    expect(result.result).toBe("ok:openai/gpt-5.5");
    expect(tried).toContain("openai/gpt-5.5");
  });

  it("gates the removal refusal on single-store mode", async () => {
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    recheckAuthSingleStoreEnabled();
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [LIVE_PROFILE]: { type: "api_key", provider: "anthropic", key: "sk-live" }, // secret-scan-ok
      },
      order: { anthropic: [LIVE_PROFILE] },
    };
    writeStore(store);
    recordRemovedAccounts([REMOVED_PROFILE], "operator", REMOVED_AT);

    const entry: SessionEntry = {
      sessionId: "s-per-agent",
      updatedAt: Date.now(),
      authProfileOverride: REMOVED_PROFILE,
      authProfileOverrideSource: "user",
    };
    const resolved = await resolveSessionAuthProfileOverride({
      cfg: {} as PlayerOneConfig,
      provider: "anthropic",
      agentDir,
      sessionEntry: entry,
      sessionStore: { "agent:main:per-agent": entry },
      sessionKey: "agent:main:per-agent",
    });
    expect(resolved).toBe(LIVE_PROFILE);
  });

  it("presentTerminalModelFailure renders the removed-account refusal in its own words", () => {
    const message =
      "This chat is pinned to Claude, which was removed on 2026-12-21. Nothing else was tried. Pick another account or model for this chat, or reconnect Claude.";
    const presented = presentTerminalModelFailure({
      attempts: [
        {
          provider: "anthropic",
          model: "claude-opus-5-5",
          error: message,
          reason: "no_usable_account",
          code: REMOVED_ACCOUNT_ERROR_CODE,
        },
      ],
    });
    expect(presented.title).toBe("Pinned account was removed");
    expect(presented.message).toBe(message);
  });

  it("/compact skips, refusal copy distinguishes disconnected vs reconnected router, and queued follow-up delivers refusal for a removed :via: account", async () => {
    const viaProfile = "anthropic:via:cliproxy:a2";
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [LIVE_PROFILE]: { type: "api_key", provider: "anthropic", key: "sk-live" }, // secret-scan-ok
      },
      order: { anthropic: [LIVE_PROFILE] },
    };
    writeStore(store);
    recordRemovedAccounts([viaProfile], "provider-disconnect", REMOVED_AT);

    // 1. /compact skips for both model@<via> and authProfileOverride:<via>.
    const compactModelAt = resolveCompactionAccount({
      cfg: {} as PlayerOneConfig,
      entry: {
        sessionId: "s-compact-via-1",
        updatedAt: Date.now(),
        providerOverride: "anthropic",
        modelOverride: `claude-opus-5-5@${viaProfile}`,
      },
      provider: "anthropic",
      agentDir,
      personsOwnChat: true,
    });
    expect(compactModelAt).toEqual({ skip: "account_unavailable" });

    const compactAuthPin = resolveCompactionAccount({
      cfg: {} as PlayerOneConfig,
      entry: {
        sessionId: "s-compact-via-2",
        updatedAt: Date.now(),
        authProfileOverride: viaProfile,
        authProfileOverrideSource: "user",
      },
      provider: "anthropic",
      agentDir,
      personsOwnChat: true,
    });
    expect(compactAuthPin).toEqual({ skip: "account_unavailable" });

    // 2. Refusal copy: router disconnected vs router connected again (including under a custom provider id).
    setProvidersDbPathForTests(path.join(agentDir, "providers-refusal.db"));
    try {
      const disconnectedText = formatRemovedPinnedAccountRefusal({
        profileId: viaProfile,
        removedAt: REMOVED_AT,
        cause: "provider-disconnect",
      });
      expect(disconnectedText).toContain("Claude · via CLIProxyAPI");
      expect(disconnectedText).toContain("2026-12-21");
      expect(disconnectedText).toContain("Nothing else was tried");
      expect(disconnectedText).toContain("Pick another model for this chat in the model picker.");
      expect(disconnectedText).toContain(
        "Connecting the same router again at the same address, with its management key, brings this account back if the router still has it.",
      );
      expect(disconnectedText).not.toContain("a2");

      // A router saved under a custom provider id (`work-router`, type `cliproxy`) also counts as connected.
      upsertProvider({ id: "work-router", type: "cliproxy", enabled: true, discovery: false }, "operator");
      const customIdConnectedText = formatRemovedPinnedAccountRefusal({
        profileId: viaProfile,
        removedAt: REMOVED_AT,
        cause: "provider-disconnect",
      });
      expect(customIdConnectedText).toContain(
        "CLIProxyAPI is connected, but Arc doesn't recognize this chat's account on it.",
      );
      expect(customIdConnectedText).toContain("Nothing else was tried");
      expect(customIdConnectedText).toContain("Open the model picker to choose another model for this chat.");
      expect(customIdConnectedText).not.toContain("a2");

      upsertProvider({ id: "cliproxy", type: "cliproxy", enabled: true, discovery: false }, "operator");
      const reconnectedText = formatRemovedPinnedAccountRefusal({
        profileId: viaProfile,
        removedAt: REMOVED_AT,
        cause: "provider-disconnect",
      });
      expect(reconnectedText).toContain("Claude · via CLIProxyAPI");
      expect(reconnectedText).toContain(
        "CLIProxyAPI is connected, but Arc doesn't recognize this chat's account on it.",
      );
      expect(reconnectedText).toContain("Nothing else was tried");
      expect(reconnectedText).toContain("model picker");
      expect(reconnectedText).not.toContain("a2");

      // 3. Queued channel follow-up on a removed :via: account delivers the refusal payload.
      const delivered: Array<{ text?: string; isError?: boolean }> = [];
      const typing: TypingController = {
        onReplyStart: async () => {},
        startTypingLoop: async () => {},
        startTypingOnText: async () => {},
        refreshTypingTtl: () => {},
        isActive: () => false,
        markRunComplete: () => {},
        markDispatchIdle: () => {},
        cleanup: () => {},
      };
      const sessionEntry: SessionEntry = {
        sessionId: "s-queued-via",
        updatedAt: Date.now(),
        providerOverride: "anthropic",
        modelOverride: `claude-opus-5-5@${viaProfile}`,
      };
      const runFollowup = createFollowupRunner({
        opts: {
          onBlockReply: async (payload) => {
            delivered.push(payload);
          },
        },
        typing,
        typingMode: "never",
        sessionEntry,
        sessionStore: { "agent:main:queued-via": sessionEntry },
        sessionKey: "agent:main:queued-via",
        defaultModel: "anthropic/claude-opus-5-5",
      });
      await runFollowup({
        prompt: "queued follow-up message",
        enqueuedAt: Date.now(),
        run: {
          agentId: "main",
          agentDir,
          sessionId: "s-queued-via",
          sessionKey: "agent:main:queued-via",
          sessionFile: path.join(agentDir, "s-queued-via.jsonl"),
          workspaceDir: agentDir,
          config: {} as PlayerOneConfig,
          provider: "anthropic",
          model: "claude-opus-5-5",
          pinnedProfileId: viaProfile,
          pickedModel: true,
          senderIsOwner: true,
          ownerAuthoritySource: "connection",
          timeoutMs: 10_000,
          blockReplyBreak: "message_end",
        },
      });
      expect(delivered).toHaveLength(1);
      expect(delivered[0]?.isError).toBe(true);
      expect(delivered[0]?.text).toContain("Claude · via CLIProxyAPI");
      expect(delivered[0]?.text).toContain(
        "CLIProxyAPI is connected, but Arc doesn't recognize this chat's account on it.",
      );
      expect(delivered[0]?.text).toContain("model picker");
      expect(delivered[0]?.text).not.toContain("a2");
    } finally {
      closeProvidersStore();
      setProvidersDbPathForTests(null);
    }
  });
});
