/**
 * A chat's picked account that is switched off in Arc: an account that is on for Chat may answer in its place, one that
 * is only when picked never does, and the pick stays saved while no other account may answer.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCliProxyVirtualAccountAdapter } from "../../../extensions/cliproxy/src/virtual-account-adapter.js";
import { setProviderExtensionInstalledStateResolver } from "../../canon/provider-extension-installed.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { withStateDirEnv } from "../../test-helpers/state-dir-env.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "../providers/virtual-account-adapter.js";
import { DEFAULT_ACCOUNT_POOL_ID, writeAccountPool } from "../routing/pools-store.js";
import { setRoutingDbPathForTests } from "../routing/store.js";
import { resolveSessionAuthProfileOverride } from "./session-override.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "./store.js";

const PICKED = "openai:picked";
const OTHER = "openai:other";
const ROUTER = "openai:via:cliproxy:a1";
const SESSION_KEY = "agent:main:main";
const OFF = { allowed: false, by: "operator", at: "2026-12-01T00:00:00.000Z" };

const routerCopy = (prefix: string, servedModels: string[]) => ({
  type: "api_key",
  provider: "openai",
  key: "test-router", // secret-scan-ok -- inert test fixture
  servedModels,
  servedKinds: ["chat"],
  via: {
    adapter: "cliproxy",
    connectionProfileId: "cliproxy:default",
    prefix,
    ref: `ref-${prefix}`,
    label: "CLIProxyAPI",
  },
});

type Case = {
  order: string[];
  /** The other account's place for Chat. */
  other: "routable" | "not_routable";
  pool?: string;
  pickedOff?: boolean;
  /** The picked account is a sign-in that has expired, rather than one switched off. */
  pickedExpired?: boolean;
  source?: "auto" | "user";
  /** A router account that is on for Chat, and the models it serves. */
  routerServes?: string[];
  /** The account was picked with the model (`model@account`), not on its own. */
  withModel?: boolean;
  /** Model and account as the model picker saves them. */
  fromPicker?: boolean;
  /** The picked account is a router's, of the same connection as the other router account. */
  pickedOnRouter?: boolean;
  /** The chat has no account of its own. */
  unpicked?: boolean;
  preserveStoredOverride?: boolean;
};

/** Settles the chat's account for one turn. Answers the account the turn asks and what the chat's row holds after it. */
async function settle(params: Case) {
  const previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  try {
    return await withStateDirEnv("picked-account-off-", async ({ stateDir }) => {
      const agentDir = path.join(stateDir, "agent");
      fs.mkdirSync(agentDir, { recursive: true });
      fs.writeFileSync(
        path.join(agentDir, "auth-profiles.json"),
        JSON.stringify({
          version: 1,
          profiles: {
            [PICKED]: params.pickedOnRouter
              ? routerCopy("p1", ["mock-1"])
              : params.pickedExpired
                ? { type: "token", provider: "openai", token: "test-picked", expires: 1 } // secret-scan-ok -- inert test fixture
                : { type: "api_key", provider: "openai", key: "test-picked" }, // secret-scan-ok -- inert test fixture
            [OTHER]: { type: "api_key", provider: "openai", key: "test-other" }, // secret-scan-ok -- inert test fixture
            ...(params.routerServes
              ? {
                  [ROUTER]: routerCopy("a1", params.routerServes),
                }
              : {}),
          },
          order: { openai: params.order },
          accountPlace: { [PICKED]: "not_routable", [OTHER]: params.other, [ROUTER]: "routable" },
          ...(params.pickedOff === false ? {} : { arcUse: { [PICKED]: OFF } }),
        }),
        "utf8",
      );
      setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
      if (params.pool) {
        writeAccountPool({
          id: params.pool,
          name: "Pool",
          isDefault: params.pool === DEFAULT_ACCOUNT_POOL_ID,
          accountOrder: params.order,
          strategy: { kind: "inherit" },
        });
      }
      const sessionEntry: SessionEntry = {
        sessionId: "s1",
        updatedAt: 1,
        ...(params.unpicked
          ? {}
          : params.withModel
            ? { providerOverride: "openai", modelOverride: `mock-1@${PICKED}` }
            : {
                ...(params.fromPicker ? { providerOverride: "openai", modelOverride: "mock-1" } : {}),
                authProfileOverride: PICKED,
                authProfileOverrideSource: params.source ?? "user",
              }),
      };
      const asked = await resolveSessionAuthProfileOverride({
        cfg: {},
        provider: "openai",
        modelId: "mock-1",
        agentDir,
        sessionEntry,
        sessionStore: { [SESSION_KEY]: sessionEntry },
        sessionKey: SESSION_KEY,
        ...(params.pool ? { poolId: params.pool } : {}),
        ...(params.preserveStoredOverride ? { preserveStoredOverride: true } : {}),
      });
      return { asked, saved: sessionEntry.authProfileOverride, source: sessionEntry.authProfileOverrideSource };
    });
  } finally {
    clearRuntimeAuthProfileStoreSnapshots();
    setRoutingDbPathForTests(null);
    if (previousSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousSingleStore;
    }
  }
}

const PLACES: Array<[string, Pick<Case, "order" | "pool">]> = [
  ["first, with no pool", { order: [PICKED, OTHER] }],
  ["last, with no pool", { order: [OTHER, PICKED] }],
  ["first in the default pool", { order: [PICKED, OTHER], pool: DEFAULT_ACCOUNT_POOL_ID }],
  ["last in the default pool", { order: [OTHER, PICKED], pool: DEFAULT_ACCOUNT_POOL_ID }],
  ["first in a named pool", { order: [PICKED, OTHER], pool: "team" }],
  ["last in a named pool", { order: [OTHER, PICKED], pool: "team" }],
];

describe("a chat's picked account that is switched off in Arc", () => {
  // The router's extension is there, so nothing but the account itself decides.
  beforeEach(() => {
    setProviderExtensionInstalledStateResolver(() => "installed");
    registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter());
  });

  afterEach(() => {
    setProviderExtensionInstalledStateResolver(undefined);
    clearVirtualAccountAdaptersForTests();
  });

  it.each(PLACES)("keeps the pick, and asks no account that is only when picked: %s", async (_name, place) => {
    expect(await settle({ ...place, other: "not_routable" })).toEqual({
      asked: PICKED,
      saved: PICKED,
      source: "user",
    });
  });

  it.each(PLACES)("asks an account that is on for Chat: %s", async (_name, place) => {
    expect((await settle({ ...place, other: "routable" })).asked).toBe(OTHER);
  });

  it.each(PLACES)(
    "asks no account that is only when picked on a turn that leaves the row alone: %s",
    async (_n, place) => {
      const settled = await settle({ ...place, other: "not_routable", preserveStoredOverride: true });
      expect(settled).toEqual({ asked: PICKED, saved: PICKED, source: "user" });
    },
  );

  it.each(PLACES)("asks the picked account again once it is switched back on: %s", async (_name, place) => {
    expect(await settle({ ...place, other: "not_routable", pickedOff: false })).toEqual({
      asked: PICKED,
      saved: PICKED,
      source: "user",
    });
  });

  it.each(PLACES)("does the same for a picked sign-in that has expired: %s", async (_name, place) => {
    const expired = { ...place, pickedOff: false, pickedExpired: true };
    expect(await settle({ ...expired, other: "not_routable" })).toEqual({
      asked: PICKED,
      saved: PICKED,
      source: "user",
    });
    expect((await settle({ ...expired, other: "routable" })).asked).toBe(OTHER);
  });

  describe("with a router account that is on for Chat", () => {
    const order = [ROUTER, OTHER, PICKED];

    it.each([
      ["with no pool", {}],
      ["in the default pool", { pool: DEFAULT_ACCOUNT_POOL_ID }],
      ["in a named pool", { pool: "team" }],
    ])("keeps the pick when that account doesn't serve the model: %s", async (_name, pool) => {
      const settled = await settle({ order, ...pool, other: "not_routable", routerServes: ["another-model"] });
      expect(settled).toEqual({ asked: PICKED, saved: PICKED, source: "user" });
    });

    it("asks it when it serves the model", async () => {
      const pool = DEFAULT_ACCOUNT_POOL_ID;
      expect((await settle({ order, pool, other: "not_routable", routerServes: ["mock-1"] })).asked).toBe(ROUTER);
    });
  });

  describe("with the model and account the picker saved, and another account on for Chat", () => {
    const order = [OTHER, PICKED];
    const kept = { asked: PICKED, saved: PICKED, source: "user" };

    it("keeps a router account's pick with no pool: the turn may ask its router's accounts alone", async () => {
      expect(await settle({ order, other: "routable", fromPicker: true, pickedOnRouter: true })).toEqual(kept);
    });

    it("keeps it too while an account of the same router is on for Chat, which the turn may ask", async () => {
      const router = { pickedOnRouter: true, routerServes: ["mock-1"] };
      expect(await settle({ order: [...order, ROUTER], other: "routable", fromPicker: true, ...router })).toEqual(kept);
    });

    it("asks the other account in a pool", async () => {
      const pool = DEFAULT_ACCOUNT_POOL_ID;
      const settled = await settle({ order, pool, other: "routable", fromPicker: true, pickedOnRouter: true });
      expect(settled.asked).toBe(OTHER);
    });

    it("asks the other account for a direct one with no pool", async () => {
      expect((await settle({ order, other: "routable", fromPicker: true })).asked).toBe(OTHER);
    });
  });

  it("places no account on a chat whose account was picked with the model", async () => {
    const order = [PICKED, OTHER];
    expect(await settle({ order, other: "not_routable", withModel: true })).toEqual({
      asked: undefined,
      saved: undefined,
      source: undefined,
    });
  });

  it("asks the first account in the order when none was picked", async () => {
    const order = [PICKED, OTHER];
    expect((await settle({ order, other: "not_routable", unpicked: true })).asked).toBe(OTHER);
  });
});
