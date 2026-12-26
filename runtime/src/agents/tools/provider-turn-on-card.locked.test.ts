/**
 * Real locked-store apply path for `askOperatorToTurnOnAfterConnect`:
 * verifies that a null result from `updateAuthProfileStoreWithLock` rolls back
 * the provider switch and reports failure instead of claiming the target is back on,
 * and that a real locked write clears `operatorDisabled` on disk.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../auth-profiles/types.js";

const state = vi.hoisted(() => ({
  agentDir: "",
  failNextLockWrite: false,
}));

vi.mock("../agent-paths.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent-paths.js")>()),
  resolvePlayerOneCodingAgentDir: () => state.agentDir,
}));
vi.mock("../auth-profiles/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth-profiles/store.js")>();
  return {
    ...actual,
    updateAuthProfileStoreWithLock: vi.fn(
      async (params: Parameters<typeof actual.updateAuthProfileStoreWithLock>[0]) => {
        if (state.failNextLockWrite) {
          state.failNextLockWrite = false;
          // Run the updater on a copy (simulating enableProvider running before disk save returns null).
          const copy = actual.ensureAuthProfileStore(params.agentDir ?? state.agentDir, { allowKeychainPrompt: false });
          await params.updater(copy);
          return null;
        }
        return await actual.updateAuthProfileStoreWithLock(params);
      },
    ),
  };
});
vi.mock("../../gateway/player-one-plans-own-account.js", () => ({
  afterChatUseMayHaveStarted: vi.fn(),
  isRoutableOwnChatAccountNow: vi.fn(() => false),
  ownChatAccountsOfProvider: vi.fn(() => []),
}));

const { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore } = await import("../auth-profiles/store.js");
const { accountUsedFor, planQuestionOpen, writeNewAccountPlacements } = await import("../auth-profiles/routability.js");
const { clearTakeOnCardsForTest } = await import("./policy/take-on-card.js");
const { askOperatorToTurnOnAfterConnect } = await import("./provider-turn-on-card.js");

const NOW = Date.UTC(2026, 11, 24, 12, 30, 0);
const CTX = { sessionKey: "agent:main:main", runId: "run-locked-1", agentId: "main" };

describe("askOperatorToTurnOnAfterConnect locked store path", () => {
  let root: string;
  let previousSingleStore: string | undefined;

  beforeEach(() => {
    previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    root = fs.mkdtempSync(path.join(os.tmpdir(), "turn-on-card-locked-"));
    state.agentDir = path.join(root, "agent");
    state.failNextLockWrite = false;
    fs.mkdirSync(state.agentDir, { recursive: true });
    const seed: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai:work": {
          type: "api_key",
          provider: "openai",
          keyRef: { source: "vault", provider: "player-one", id: "key-1" },
          metadata: { displayName: "Work API" },
        },
      },
      operatorDisabled: { "openai:work": { setAt: NOW - 1000 } },
      accountPlace: { "openai:work": "routable" },
      accountKindPlaces: { "openai:work": { places: {} } },
    };
    fs.writeFileSync(path.join(state.agentDir, "auth-profiles.json"), JSON.stringify(seed));
    clearRuntimeAuthProfileStoreSnapshots();
    clearTakeOnCardsForTest();
  });

  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    clearTakeOnCardsForTest();
    if (previousSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousSingleStore;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("rolls back the provider switch and reports failure when updateAuthProfileStoreWithLock returns null", async () => {
    const answers = new Map<string, (yes: boolean | null) => void>();
    const notes: Array<{ text: string; event: unknown }> = [];
    const enableProvider = vi.fn(() => true);
    const disableProvider = vi.fn(() => true);
    const afterEnabled = vi.fn();

    state.failNextLockWrite = true;
    const asked = await askOperatorToTurnOnAfterConnect(
      {
        providerId: "openai",
        profileId: "openai:work",
        providerStayedOff: true,
        accountStayedOff: true,
        savedKind: "key",
      },
      CTX,
      {
        providerRows: () => [{ id: "openai", type: "openai", enabled: false, discovery: false }],
        readDiscoveredModels: () => [],
        readConfiguredModels: () => [],
        readAutomaticHarnesses: () => [],
        timeZone: "UTC",
        enableProvider,
        disableProvider,
        afterEnabled,
        now: () => NOW,
        card: {
          askOperator: (ask) => new Promise<boolean | null>((resolve) => answers.set(ask.id, resolve)),
          deliverNote: async (params: { input: { text: string; data?: Record<string, unknown> } }) => {
            notes.push({ text: params.input.text, event: params.input.data?.event });
          },
          recordNote: async () => undefined,
          askingOrigin: () => ({ origin: "operator" as const, passedOn: false }),
          waiting: {
            keep: async () => undefined,
            markAnswered: async () => undefined,
            forget: async () => undefined,
          },
        },
      },
    );
    expect(asked.ok).toBe(true);
    if (!asked.ok) {
      throw new Error("expected ok");
    }

    answers.get(asked.approvalId)?.(true);
    await vi.waitFor(() => expect(notes).toHaveLength(1));

    expect(enableProvider).toHaveBeenCalledExactlyOnceWith("openai");
    expect(disableProvider).toHaveBeenCalledExactlyOnceWith("openai");
    expect(afterEnabled).not.toHaveBeenCalled();
    expect(notes[0]?.event).toBe("failed");
    expect(notes[0]?.text).toContain("could not be turned back on");
    expect(notes[0]?.text).not.toContain("is back on");
  });

  it("clears operatorDisabled on disk through the real locked updater when approved", async () => {
    const answers = new Map<string, (yes: boolean | null) => void>();
    const notes: Array<{ text: string; event: unknown }> = [];
    const enableProvider = vi.fn(() => true);
    const afterEnabled = vi.fn();

    const asked = await askOperatorToTurnOnAfterConnect(
      {
        providerId: "openai",
        profileId: "openai:work",
        providerStayedOff: true,
        accountStayedOff: true,
        savedKind: "key",
      },
      CTX,
      {
        providerRows: () => [{ id: "openai", type: "openai", enabled: false, discovery: false }],
        readDiscoveredModels: () => [],
        readConfiguredModels: () => [],
        readAutomaticHarnesses: () => [],
        timeZone: "UTC",
        enableProvider,
        afterEnabled,
        now: () => NOW,
        card: {
          askOperator: (ask) => new Promise<boolean | null>((resolve) => answers.set(ask.id, resolve)),
          deliverNote: async (params: { input: { text: string; data?: Record<string, unknown> } }) => {
            notes.push({ text: params.input.text, event: params.input.data?.event });
          },
          recordNote: async () => undefined,
          askingOrigin: () => ({ origin: "operator" as const, passedOn: false }),
          waiting: {
            keep: async () => undefined,
            markAnswered: async () => undefined,
            forget: async () => undefined,
          },
        },
      },
    );
    expect(asked.ok).toBe(true);
    if (!asked.ok) {
      throw new Error("expected ok");
    }

    answers.get(asked.approvalId)?.(true);
    await vi.waitFor(() => expect(notes).toHaveLength(1));

    expect(enableProvider).toHaveBeenCalledExactlyOnceWith("openai");
    expect(afterEnabled).toHaveBeenCalledWith(expect.objectContaining({ enabledProvider: true, enabledAccount: true }));
    expect(notes[0]?.event).toBe("completed");
    clearRuntimeAuthProfileStoreSnapshots();
    const persisted = ensureAuthProfileStore(state.agentDir, { allowKeychainPrompt: false });
    expect(persisted.operatorDisabled?.["openai:work"]).toBeUndefined();
  });

  it("starts no use of an account whose plan question is still open when the operator says yes", async () => {
    const ID = "cloud-ollama:default";
    const seed: AuthProfileStore = {
      version: 1,
      profiles: {
        [ID]: {
          type: "api_key",
          provider: "cloud-ollama",
          keyRef: { source: "vault", provider: "player-one", id: "key-2" },
        },
      },
      operatorDisabled: { [ID]: { setAt: NOW - 1000 } },
      accountYesSince: NOW - 5000,
    };
    writeNewAccountPlacements({ store: seed, profileId: ID, holdBillingUses: true, holdEveryUse: true });
    fs.writeFileSync(path.join(state.agentDir, "auth-profiles.json"), JSON.stringify(seed));
    clearRuntimeAuthProfileStoreSnapshots();
    const answers = new Map<string, (yes: boolean | null) => void>();
    const events: unknown[] = [];
    const texts: string[] = [];
    const asked = await askOperatorToTurnOnAfterConnect(
      {
        providerId: "cloud-ollama",
        profileId: ID,
        providerStayedOff: true,
        accountStayedOff: true,
        savedKind: "key",
      },
      CTX,
      {
        providerRows: () => [{ id: "cloud-ollama", type: "cloud-ollama", enabled: false, discovery: false }],
        readDiscoveredModels: () => [],
        readConfiguredModels: () => [],
        readAutomaticHarnesses: () => [],
        timeZone: "UTC",
        enableProvider: () => true,
        afterEnabled: vi.fn(),
        now: () => NOW,
        card: {
          askOperator: (ask) => {
            expect(ask.operatorOnly).toBe(true);
            return new Promise<boolean | null>((resolve) => answers.set(ask.id, resolve));
          },
          deliverNote: async (params: { input: { text: string; data?: Record<string, unknown> } }) => {
            events.push(params.input.data?.event);
            texts.push(params.input.text);
          },
          recordNote: async () => undefined,
          askingOrigin: () => ({ origin: "operator" as const, passedOn: false }),
          waiting: {
            keep: async () => undefined,
            markAnswered: async () => undefined,
            forget: async () => undefined,
          },
        },
      },
    );
    if (!asked.ok) {
      throw new Error("expected ok");
    }
    answers.get(asked.approvalId)?.(true);
    await vi.waitFor(() => expect(events).toEqual(["completed"]));
    expect(texts[0]).toContain("until they answer about its plan: call providers(action=use_for, profileId) now");

    clearRuntimeAuthProfileStoreSnapshots();
    const persisted = ensureAuthProfileStore(state.agentDir, { allowKeychainPrompt: false });
    expect(persisted.operatorDisabled?.[ID]).toBeUndefined();
    expect(planQuestionOpen(persisted, ID)).toBe(true);
    const rows = accountUsedFor({ store: persisted, profileId: ID, now: NOW }) ?? [];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.filter((row) => row.routable)).toEqual([]);
  });
});
