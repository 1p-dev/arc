import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { readHarnessPoolRecordStrict, writeHarnessPoolRecord } from "../../gateway/harness-pool/list-store.js";
import {
  closeProvidersStore,
  type ProviderRecord,
  setProvidersDbPathForTests,
  upsertProvider,
} from "../providers/store.js";
import { closeRoutingStore, readAllowedModelKeys, setModelSwitch, setRoutingDbPathForTests } from "../routing/store.js";
import {
  confirmAccountPlaces,
  placeAccountForAllowedModel,
  placeAccountForKind,
  setAccountPlace,
} from "./account-place.js";
import { upsertAuthProfileWithLock } from "./profiles.js";
import { accountUsedFor, isPlaceStepOpen, readAccountPlace, storedProfileCanBillEitherWay } from "./routability.js";
import { holdMovedRouter, holdRoutersMovedByConfig, routerConnectionMoves } from "./router-moved.js";
import { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore } from "./store.js";
import type { AuthProfileStore } from "./types.js";

const CONNECTION = "cliproxy:default";
const COPY = "anthropic:via:cliproxy:a1";
const DIRECT = "anthropic:me";
const ROUTER = "https://router.example.com/v1";

const row = (baseUrl?: string, type = "cliproxy", id = "cliproxy") =>
  ({ id, type, enabled: true, discovery: true, ...(baseUrl ? { baseUrl } : {}) }) as ProviderRecord;

describe("whether a write moves a router connection", () => {
  it.each([
    ["the same address", ROUTER],
    ["a trailing slash", "https://router.example.com/v1/"],
    ["no /v1", "https://router.example.com"],
    ["another letter case of the host", "https://ROUTER.Example.com/v1"],
    ["the default port", "https://router.example.com:443/v1"],
  ])("is no move: %s", (_what, baseUrl) => {
    expect(routerConnectionMoves({ existing: row(ROUTER), next: row(baseUrl) })).toBe(false);
  });

  it.each([
    ["another host", "https://other.example.com/v1"],
    ["another port", "https://router.example.com:8443/v1"],
    ["http in place of https", "http://router.example.com/v1"],
    ["another path in front", "https://router.example.com/team/v1"],
    ["no address", undefined],
  ])("is a move: %s", (_what, baseUrl) => {
    expect(routerConnectionMoves({ existing: row(ROUTER), next: row(baseUrl) })).toBe(true);
  });

  it("judges a router by its type under any id, and leaves every other provider alone", () => {
    const other = "https://other.example.com/v1";
    expect(
      routerConnectionMoves({ existing: row(ROUTER, "cliproxy", "home"), next: row(other, "cliproxy", "home") }),
    ).toBe(true);
    expect(
      routerConnectionMoves({
        existing: row(ROUTER, "openai_compat", "mine"),
        next: row(other, "openai_compat", "mine"),
      }),
    ).toBe(false);
  });

  it("compares a row that had no address with the config's", () => {
    const cfg = { models: { providers: { cliproxy: { baseUrl: ROUTER, models: [] } } } } as PlayerOneConfig;
    setProvidersDbPathForTests(":memory:");
    try {
      expect(routerConnectionMoves({ existing: row(), next: row("https://router.example.com"), cfg })).toBe(false);
      expect(routerConnectionMoves({ existing: row(), next: row("https://other.example.com"), cfg })).toBe(true);
      expect(routerConnectionMoves({ existing: row(), next: row(), cfg })).toBe(false);
    } finally {
      closeProvidersStore();
      setProvidersDbPathForTests(null);
    }
  });
});

describe("the accounts of a router that moves", () => {
  let agentDir: string;
  let savedSingleStore: string | undefined;

  const seed = (): AuthProfileStore =>
    ({
      version: 1,
      accountYesSince: 1,
      profiles: {
        [CONNECTION]: { type: "api_key", provider: "cliproxy", key: "fixture-router-key" }, // secret-scan-ok: inert fixture
        [COPY]: {
          type: "api_key",
          provider: "anthropic",
          key: "fixture-router-key", // secret-scan-ok: inert fixture
          accountKind: "subscription",
          servedModels: ["claude-sonnet-5-5"],
          servedKinds: ["chat", "pdf-reading"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: CONNECTION,
            prefix: "a1",
            ref: "a1.json",
            label: "CLIProxyAPI",
          },
        },
        [DIRECT]: { type: "api_key", provider: "anthropic", key: "fixture-direct-key" }, // secret-scan-ok: inert fixture
      },
      accountPlace: { [CONNECTION]: "routable", [COPY]: "routable", [DIRECT]: "routable" },
      accountKindPlaces: { [CONNECTION]: { places: {} }, [DIRECT]: { places: { "pdf-reading": "routable" } } },
      accountYes: {
        [CONNECTION]: { chat: { by: "operator", at: 1, via: "add", phrase: "pay_per_use" } },
        [DIRECT]: { chat: { by: "operator", at: 1, via: "add", phrase: "pay_per_use" } },
      },
    }) as AuthProfileStore;
  const read = () => ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });

  beforeEach(() => {
    savedSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "router-moved-"));
    setProvidersDbPathForTests(path.join(agentDir, "providers.db"));
    setRoutingDbPathForTests(path.join(agentDir, "routing.db"));
    fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify(seed()), "utf8");
    clearRuntimeAuthProfileStoreSnapshots();
  });

  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    if (savedSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = savedSingleStore;
    }
    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  it("wait for the operator with every use, one in a plan included, and no other account does", async () => {
    expect(await holdMovedRouter({ provider: "cliproxy", agentDir })).toEqual([CONNECTION, COPY]);
    const store = read();
    for (const profileId of [CONNECTION, COPY]) {
      expect(isPlaceStepOpen(store, profileId)).toBe(true);
      expect(readAccountPlace(store, profileId, "chat")).toBe("not_routable");
      expect(store.accountYes?.[profileId]).toBeUndefined();
      // Allowing one model of it lifts nothing.
      expect(storedProfileCanBillEitherWay(store, profileId)).toBe(true);
    }
    expect(readAccountPlace(store, COPY, "pdf-reading")).toBe("not_routable");
    expect(accountUsedFor({ store, profileId: COPY })?.find((entry) => entry.kind === "chat")).toMatchObject({
      canBill: false,
      proposed: "routable",
      held: true,
      why: "held",
    });
    expect(isPlaceStepOpen(store, DIRECT)).toBe(false);
    expect(readAccountPlace(store, DIRECT, "chat")).toBe("routable");
  });

  it("are not switched on by a model allowed meanwhile, one in a plan included", async () => {
    await holdMovedRouter({ provider: "cliproxy", agentDir });
    await setAccountPlace({ profileId: DIRECT, place: "not_routable", agentDir });
    const commit = vi.fn();
    const allowed = { provider: "anthropic", kind: "chat", rowPhrase: "in_your_plan", via: "page" } as const;
    await expect(placeAccountForAllowedModel({ ...allowed, commit, agentDir })).rejects.toThrow(
      "Switch the use on in the account's Used for panel on the Accounts page",
    );
    expect(commit).not.toHaveBeenCalled();
    expect(readAccountPlace(read(), COPY, "chat")).toBe("not_routable");
  });

  it("wait, and the move is refused, when the harness lists can't be read", async () => {
    closeRoutingStore();
    setRoutingDbPathForTests(agentDir);
    await expect(holdMovedRouter({ provider: "cliproxy", agentDir })).rejects.toThrow("not moved");
    expect(readAccountPlace(read(), CONNECTION, "chat")).toBe("not_routable");
  });

  it("are used again once the operator answers, each by its own answer", async () => {
    await holdMovedRouter({ provider: "cliproxy", agentDir });
    await confirmAccountPlaces({ profileId: COPY, places: { chat: "routable" }, via: "add", agentDir });
    const store = read();
    expect(isPlaceStepOpen(store, COPY)).toBe(false);
    expect(readAccountPlace(store, COPY, "chat")).toBe("routable");
    expect(readAccountPlace(store, COPY, "pdf-reading")).toBe("not_routable");
    expect(storedProfileCanBillEitherWay(store, COPY)).toBe(false);
    expect(readAccountPlace(store, CONNECTION, "chat")).toBe("not_routable");
  });

  describe("and their models allowed one by one", () => {
    const MODEL = "cliproxy/plan-x";
    const allowed = () => [...readAllowedModelKeys("chat")];

    beforeEach(async () => {
      setModelSwitch("chat", MODEL, "always");
      await holdMovedRouter({ provider: "cliproxy", agentDir });
      expect(allowed()).toEqual([MODEL]);
    });

    it.each([
      ["kept off", { chat: "not_routable" as const }],
      ["left out", {}],
    ])("go when the step is answered with Chat %s", async (_what, places) => {
      await confirmAccountPlaces({ profileId: CONNECTION, places, via: "add", agentDir });
      expect(isPlaceStepOpen(read(), CONNECTION)).toBe(false);
      expect(allowed()).toEqual([]);
    });

    it("go when another use is switched on in Used for, which answers the step with Chat off", async () => {
      await placeAccountForKind({
        profileId: CONNECTION,
        kind: "pdf-reading",
        place: "routable",
        yes: { via: "page" },
        agentDir,
      });
      expect(isPlaceStepOpen(read(), CONNECTION)).toBe(false);
      expect(allowed()).toEqual([]);
    });

    it("stay when Chat is switched on, and when another provider's account is answered", async () => {
      await confirmAccountPlaces({ profileId: COPY, places: { chat: "not_routable" }, via: "add", agentDir });
      expect(allowed()).toEqual([MODEL]);
      await confirmAccountPlaces({ profileId: CONNECTION, places: { chat: "routable" }, via: "add", agentDir });
      expect(allowed()).toEqual([MODEL]);
    });

    it("keep the step open when they can't be read", async () => {
      closeRoutingStore();
      setRoutingDbPathForTests(agentDir);
      const answers = [
        () => confirmAccountPlaces({ profileId: CONNECTION, places: {}, via: "add", agentDir }),
        () =>
          placeAccountForKind({
            profileId: CONNECTION,
            kind: "pdf-reading",
            place: "routable",
            yes: { via: "page" },
            agentDir,
          }),
      ];
      for (const answer of answers) {
        await expect(answer()).rejects.toThrow("routing store unavailable");
        expect(isPlaceStepOpen(read(), CONNECTION)).toBe(true);
        expect(readAccountPlace(read(), CONNECTION, "pdf-reading")).toBe("not_routable");
      }
    });
  });

  it("follow the config's address while the row has none: the first look and the same address change nothing", async () => {
    const at = (baseUrl: string) =>
      ({ models: { providers: { cliproxy: { baseUrl, models: [] } } } }) as PlayerOneConfig;
    const answers = () => {
      const { accountPlace, accountKindPlaces, accountYes } = read();
      return structuredClone({ accountPlace, accountKindPlaces, accountYes });
    };
    const before = answers();
    for (const baseUrl of [ROUTER, ROUTER, "https://ROUTER.example.com:443/"]) {
      expect(await holdRoutersMovedByConfig(at(baseUrl), { agentDir })).toEqual([]);
      expect(answers()).toEqual(before);
    }
    expect(await holdRoutersMovedByConfig(at("https://other.example.com/v1"), { agentDir })).toEqual([
      CONNECTION,
      COPY,
    ]);
    expect(readAccountPlace(read(), CONNECTION, "chat")).toBe("not_routable");
    await confirmAccountPlaces({ profileId: CONNECTION, places: { chat: "routable" }, via: "add", agentDir });
    expect(await holdRoutersMovedByConfig(at("https://other.example.com/v1"), { agentDir })).toEqual([]);
    expect(readAccountPlace(read(), CONNECTION, "chat")).toBe("routable");
  });

  const configAt = (baseUrl: string) =>
    ({ models: { providers: { cliproxy: { baseUrl, models: [] } } } }) as PlayerOneConfig;
  const ELSEWHERE = "https://other.example.com/v1";
  const harnessYes = () => {
    const result = readHarnessPoolRecordStrict("claude");
    return result.status === "present" ? result.record.accounts[0]?.yes : undefined;
  };

  it.each([
    ["no address", {} as PlayerOneConfig],
    ["a query", configAt(`${ROUTER}?team=a`)],
    ["a fragment", configAt(`${ROUTER}#a`)],
    ["a user name", configAt("https://someone@router.example.com/v1")],
  ])("wait when the config gives %s in place of the address, once, and again when it is back", async (_what, next) => {
    const chat = () => readAccountPlace(read(), CONNECTION, "chat");
    const allow = () =>
      confirmAccountPlaces({ profileId: CONNECTION, places: { chat: "routable" }, via: "add", agentDir });
    await holdRoutersMovedByConfig(configAt(ROUTER), { agentDir });
    expect(await holdRoutersMovedByConfig(next, { agentDir })).toEqual([CONNECTION, COPY]);
    expect(chat()).toBe("not_routable");
    await allow();
    expect(await holdRoutersMovedByConfig(next, { agentDir })).toEqual([]);
    expect(chat()).toBe("routable");
    expect(await holdRoutersMovedByConfig(configAt(ROUTER), { agentDir })).toEqual([CONNECTION, COPY]);
    expect(chat()).toBe("not_routable");
  });

  it("are left alone on the first look at a config that gives no address", async () => {
    for (let look = 0; look < 2; look += 1) {
      expect(await holdRoutersMovedByConfig({} as PlayerOneConfig, { agentDir })).toEqual([]);
    }
    expect(readAccountPlace(read(), CONNECTION, "chat")).toBe("routable");
  });

  it("are left alone when a plugin address nothing calls is cleaned up, and wait once the plugin is allowed", async () => {
    const plugin = (allow: string[], baseUrl?: string) =>
      ({ plugins: { allow, entries: { cliproxy: { config: baseUrl ? { baseUrl } : {} } } } }) as PlayerOneConfig;
    for (const cfg of [plugin(["email"], ROUTER), plugin(["email"])]) {
      expect(await holdRoutersMovedByConfig(cfg, { agentDir })).toEqual([]);
    }
    expect(await holdRoutersMovedByConfig(plugin(["email", "cliproxy"], ROUTER), { agentDir })).toEqual([
      CONNECTION,
      COPY,
    ]);
  });

  it("keep the config's address they had last when their connection gets a new key", async () => {
    await holdRoutersMovedByConfig(configAt(ROUTER), { agentDir });
    await upsertAuthProfileWithLock({
      profileId: CONNECTION,
      credential: { type: "api_key", provider: "cliproxy", key: "fixture-new-key" }, // secret-scan-ok: inert fixture
      agentDir,
    });
    expect(isPlaceStepOpen(read(), CONNECTION)).toBe(false);
    expect(await holdRoutersMovedByConfig(configAt(ELSEWHERE), { agentDir })).toEqual([CONNECTION, COPY]);
  });

  it("are held on a later look when they can't be saved on the first", async () => {
    await holdRoutersMovedByConfig(configAt(ROUTER), { agentDir });
    const file = path.join(agentDir, "auth-profiles.json");
    const stored = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, "{ not json", "utf8");
    expect(await holdRoutersMovedByConfig(configAt(ELSEWHERE), { agentDir, retryDelaysMs: [150] })).toEqual([]);
    fs.writeFileSync(file, stored, "utf8");
    clearRuntimeAuthProfileStoreSnapshots();
    expect(readAccountPlace(read(), CONNECTION, "chat")).toBe("routable");
    await vi.waitFor(() => expect(readAccountPlace(read(), COPY, "chat")).toBe("not_routable"), { timeout: 5_000 });
  });

  it("lose a harness list's own yes on a later look when the lists can't be saved on the first", async () => {
    await holdRoutersMovedByConfig(configAt(ROUTER), { agentDir });
    writeHarnessPoolRecord("claude", {
      accounts: [{ profileId: CONNECTION, yes: { at: 1, via: "page", phrase: "pay_per_use" } }],
    });
    closeRoutingStore();
    setRoutingDbPathForTests(agentDir);
    expect(await holdRoutersMovedByConfig(configAt(ELSEWHERE), { agentDir, retryDelaysMs: [] })).toEqual([]);
    expect(readAccountPlace(read(), CONNECTION, "chat")).toBe("not_routable");
    closeRoutingStore();
    setRoutingDbPathForTests(path.join(agentDir, "routing.db"));
    expect(harnessYes()).toBeDefined();
    expect(await holdRoutersMovedByConfig(configAt(ELSEWHERE), { agentDir })).toEqual([CONNECTION, COPY]);
    expect(harnessYes()).toBeUndefined();
    expect(await holdRoutersMovedByConfig(configAt(ELSEWHERE), { agentDir })).toEqual([]);
  });

  it("don't follow the config while the row has its own address", async () => {
    upsertProvider(row(ROUTER), "operator");
    for (const baseUrl of [ROUTER, "https://other.example.com/v1"]) {
      const cfg = { models: { providers: { cliproxy: { baseUrl, models: [] } } } } as PlayerOneConfig;
      expect(await holdRoutersMovedByConfig(cfg, { agentDir })).toEqual([]);
    }
    expect(readAccountPlace(read(), CONNECTION, "chat")).toBe("routable");
  });
});
