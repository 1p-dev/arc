import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setProviderExtensionInstalledStateResolver } from "../../canon/provider-extension-installed.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
  type VirtualAccountAdapter,
} from "../providers/virtual-account-adapter.js";
import { writeAccountPool } from "../routing/pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../routing/store.js";
import { type AccountTurn, dropAgentNamedAccount, withoutAgentNamedAccount } from "./drop-agent-named-account.js";
import { settleSessionAccount } from "./place-session-account.js";
import { RecentPlacements } from "./placement-recent.js";
import type { AuthProfileStore } from "./types.js";

const NOW = Date.UTC(2026, 0, 5, 8, 0, 0);
const TURN: AccountTurn = { now: NOW };
const signIn = { type: "oauth", provider: "anthropic", access: "a", refresh: "r", expires: 4_102_444_800_000 };
const store = (on: boolean, over: Partial<AuthProfileStore> = {}) =>
  ({
    version: 1,
    profiles: { "anthropic:kept": signIn, ...(on ? { "anthropic:on": signIn } : {}) },
    accountPlace: { "anthropic:kept": "not_routable", ...(on ? { "anthropic:on": "routable" } : {}) },
    ...over,
  }) as unknown as AuthProfileStore;
const chat = (over: Partial<SessionEntry> = {}): SessionEntry => ({
  sessionId: "s",
  updatedAt: 1,
  providerOverride: "anthropic",
  modelOverride: "claude-opus-5-5",
  authProfileOverride: "anthropic:kept",
  authProfileOverrideSource: "user",
  ...over,
});
const pool = (id: string, accountOrder: string[]) =>
  writeAccountPool({ id, name: id, isDefault: id === "default", accountOrder, strategy: { kind: "inherit" } });

describe("an account used only when picked, on a chat where no person named it", () => {
  let dir = "";

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "drop-agent-named-account-"));
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
    setProviderExtensionInstalledStateResolver(() => "installed");
    registerVirtualAccountAdapter({
      id: "cliproxy",
      connectionHealth: () => ({ healthy: true }),
    } as unknown as VirtualAccountAdapter);
  });

  afterEach(() => {
    setProviderExtensionInstalledStateResolver(undefined);
    clearVirtualAccountAdaptersForTests();
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe("brought by a move to the default, stays while no other account can take its place", () => {
    const moved = () =>
      chat({
        modelOverride: "claude-opus-5-5@anthropic:kept",
        modelAccountByArc: true,
        authProfileOverride: undefined,
        authProfileOverrideSource: undefined,
      });
    const refused = { errorCount: 1, disabledUntil: NOW + 60_000, disabledReason: "auth_permanent" as const };
    const atLimit = { errorCount: 0, usageCooldownUntil: NOW + 60_000 };

    it.each<{ what: string; over: Partial<AuthProfileStore> }>([
      {
        what: "is off in Arc",
        over: { arcUse: { "anthropic:on": { allowed: false, by: "operator", at: "2026-01-01T00:00:00.000Z" } } },
      },
      { what: "was turned off by the operator", over: { operatorDisabled: { "anthropic:on": { setAt: NOW - 1 } } } },
      { what: "had its sign-in refused", over: { usageStats: { "anthropic:on": refused } } },
    ])("with no pool, when the other one $what", ({ over }) => {
      const entry = moved();
      expect(dropAgentNamedAccount(entry, store(true, over), TURN)).toBe(false);
      expect(entry).toMatchObject({ modelOverride: "claude-opus-5-5@anthropic:kept", modelAccountByArc: true });
      // One an agent, Auto or a rule put on the chat leaves it all the same, moved since or not.
      for (const modelInitiatedBy of ["agent", "auto", "rule"] as const) {
        const written = { ...moved(), modelInitiatedBy };
        expect(dropAgentNamedAccount(written, store(true, over), TURN)).toBe(true);
        expect(written.modelOverride).toBe("claude-opus-5-5");
      }
      const beside = chat({ modelInitiatedBy: "agent" });
      expect(dropAgentNamedAccount(beside, store(true, over), TURN)).toBe(true);
      expect(beside.authProfileOverride).toBeUndefined();
    });

    it("when the other one is a router's account that needs a sign-in there, and not once it is signed in", () => {
      const via = "anthropic:via:cliproxy:a1";
      const withRouters = (status: "active" | "sign_in_failed") =>
        store(false, {
          profiles: {
            "anthropic:kept": signIn,
            [via]: {
              type: "api_key",
              provider: "anthropic",
              key: "test-router", // secret-scan-ok: inert fixture
              servedModels: ["claude-opus-5-5"],
              servedKinds: ["chat"],
              display: { status },
              via: {
                adapter: "cliproxy",
                connectionProfileId: "cliproxy:default",
                prefix: "a1",
                ref: "a1",
                label: "CLIProxyAPI",
              },
            },
          } as unknown as AuthProfileStore["profiles"],
          accountPlace: { "anthropic:kept": "not_routable", [via]: "routable" },
        });
      expect(dropAgentNamedAccount(moved(), withRouters("sign_in_failed"), TURN)).toBe(false);
      expect(dropAgentNamedAccount(moved(), withRouters("active"), TURN)).toBe(true);
      // One an agent put on the chat leaves it either way.
      const agents = { ...moved(), modelInitiatedBy: "agent" as const };
      expect(dropAgentNamedAccount(agents, withRouters("sign_in_failed"), TURN)).toBe(true);
    });

    it("when the other one is outside the chat's pool, and not when it is in it", () => {
      pool("default", ["anthropic:on"]);
      pool("client", ["anthropic:kept"]);
      expect(dropAgentNamedAccount(moved(), store(true), { ...TURN, poolId: "client" })).toBe(false);
      pool("client", ["anthropic:kept", "anthropic:on"]);
      expect(dropAgentNamedAccount(moved(), store(true), { ...TURN, poolId: "client" })).toBe(true);
    });

    it("but not when the other one only rests at a limit", () => {
      const entry = moved();
      expect(dropAgentNamedAccount(entry, store(true, { usageStats: { "anthropic:on": atLimit } }), TURN)).toBe(true);
      expect(entry.modelOverride).toBe("claude-opus-5-5");
    });
  });

  it("leaves a chat's row for the turn, and stays when a person named it", () => {
    const agents = chat({ modelInitiatedBy: "agent" });
    expect(dropAgentNamedAccount(agents, store(true), TURN)).toBe(true);
    expect(agents.authProfileOverride).toBeUndefined();
    expect(agents.modelOverride).toBe("claude-opus-5-5");
    const persons = chat();
    expect(dropAgentNamedAccount(persons, store(true), TURN)).toBe(false);
    expect(persons.authProfileOverride).toBe("anthropic:kept");
  });

  it("leaves the model it was written in, for one an agent or Auto chose", () => {
    const written = { modelOverride: "claude-opus-5-5@anthropic:kept", authProfileOverride: undefined };
    for (const modelInitiatedBy of ["agent", "auto"] as const) {
      const entry = chat({ ...written, authProfileOverrideSource: undefined, modelInitiatedBy });
      expect(dropAgentNamedAccount(entry, store(true), TURN)).toBe(true);
      expect(entry.modelOverride).toBe("claude-opus-5-5");
    }
    const persons = chat({ ...written, authProfileOverrideSource: undefined });
    expect(dropAgentNamedAccount(persons, store(true), TURN)).toBe(false);
  });

  it("leaves the model it was written in, for one Arc moved the chat to", () => {
    const written = {
      modelOverride: "claude-opus-5-5@anthropic:kept",
      authProfileOverride: undefined,
      authProfileOverrideSource: undefined,
    };
    const notice = {
      oldModel: "openai/gpt-6",
      newModel: "anthropic/claude-opus-5-5",
      reason: "the account is switched off",
      at: 1,
    };
    for (const moved of [{ modelAccountByArc: true as const }, { repinNotice: notice }]) {
      const entry = chat({ ...written, ...moved });
      expect(dropAgentNamedAccount(entry, store(false), TURN)).toBe(false);
      expect(dropAgentNamedAccount(entry, store(true), TURN)).toBe(true);
      expect(entry.modelOverride).toBe("claude-opus-5-5");
      expect(entry.modelAccountByArc).toBeUndefined();
    }
    // A notice about another model, or one that kept the choice, leaves the account the person's.
    for (const repinNotice of [
      { ...notice, newModel: "anthropic/claude-other" },
      { ...notice, keepsChoice: true as const },
    ]) {
      expect(dropAgentNamedAccount(chat({ ...written, repinNotice }), store(true), TURN)).toBe(false);
    }
  });

  it("does not take an account a person set beside a model Auto chose", () => {
    const entry = chat({ modelOverride: "claude-opus-5-5@anthropic:kept", modelInitiatedBy: "auto" });
    expect(dropAgentNamedAccount(entry, store(true), TURN)).toBe(true);
    expect(entry).toMatchObject({ modelOverride: "claude-opus-5-5", authProfileOverride: "anthropic:kept" });
  });

  it.each([
    ["beside the model", {}],
    ["in the model", { modelOverride: "claude-opus-5-5@anthropic:kept", authProfileOverride: undefined }],
  ])("is what the chat's fast mode stays for when it was named %s", (_name, over) => {
    const entry = chat({ modelInitiatedBy: "agent", fastMode: true, fastModeCostShown: true, ...over });
    expect(dropAgentNamedAccount(entry, store(true), TURN)).toBe(true);
    expect(entry.fastModeFor).toEqual({ accounts: ["anthropic:kept"], at: NOW });

    // Accounts with a plain key, so no sign-in add-on is needed to place on one.
    const keys = store(true);
    for (const id of Object.keys(keys.profiles)) {
      keys.profiles[id] = { type: "api_key", provider: "anthropic", key: `test-${id}` }; // secret-scan-ok: inert fixture
    }
    const deps = {
      usageOf: () => undefined,
      profileOf: () => undefined,
      recent: new RecentPlacements(),
      requestRead: () => {},
    };
    expect(settleSessionAccount({ entry, store: keys, provider: "anthropic", now: NOW, deps })).toBe("anthropic:on");
    expect(entry.fastModeFor).toEqual({ accounts: ["anthropic:kept"], at: NOW });
  });

  it("is taken off a copy for a turn that may not write the row", () => {
    const entry = chat({ modelInitiatedBy: "agent" });
    expect(withoutAgentNamedAccount(entry, () => store(true), TURN).authProfileOverride).toBeUndefined();
    expect(entry.authProfileOverride).toBe("anthropic:kept");
    const persons = chat();
    expect(withoutAgentNamedAccount(persons, () => store(true), TURN)).toBe(persons);
  });
});
