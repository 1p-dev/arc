import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import { DEFAULT_ACCOUNT_POOL_ID, readAccountPool, writeAccountPool } from "../routing/pools-store.js";
import { setRoutingDbPathForTests } from "../routing/store.js";
import { settleOAuthConnect } from "./oauth-connect-common.js";
import { resolveSessionAuthProfileOverride } from "./session-override.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "./store.js";
import type { AuthProfileStore } from "./types.js";

/**
 * D-1207 review R2-2 and a wiring nit, at real call sites:
 * - A Default chat whose session carries an override on an account only in G1 (it moved there from G1, or a user pin
 *   names it) is never served that account when Default holds no account of its provider.
 * - A reconnect that lands on a new id (`settleOAuthConnect`, "replaced") puts the new id in the old row's pools.
 */

let stateDir = "";
let agentDir = "";
let previousStateDir: string | undefined;
let previousSingleStore: string | undefined;

beforeEach(() => {
  previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "t1207-session-account-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  agentDir = path.join(stateDir, "agents", "default", "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(
    path.join(agentDir, "auth-profiles.json"),
    JSON.stringify({
      version: 1,
      profiles: {
        "anthropic:g1-only": { type: "api_key", provider: "anthropic", key: "test-g1" }, // secret-scan-ok -- inert test fixture
        "openai:b": { type: "api_key", provider: "openai", key: "test-b" }, // secret-scan-ok -- inert test fixture
      },
    }),
    "utf8",
  );
  setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
  writeAccountPool({
    id: DEFAULT_ACCOUNT_POOL_ID,
    name: "Default Pool",
    isDefault: true,
    accountOrder: ["openai:b"],
    strategy: { kind: "inherit" },
  });
  writeAccountPool({
    id: "g1",
    name: "G1",
    isDefault: false,
    accountOrder: ["anthropic:g1-only"],
    strategy: { kind: "inherit" },
  });
});

afterEach(() => {
  clearRuntimeAuthProfileStoreSnapshots();
  setRoutingDbPathForTests(null);
  if (previousSingleStore === undefined) {
    delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  } else {
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousSingleStore;
  }
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("a Default chat never runs on a G1-only account (D-1207 review R2-2)", () => {
  for (const source of ["auto", "user"] as const) {
    it(`drops a ${source} override on the G1 account, with no pool named (a Default chat)`, async () => {
      const sessionEntry = {
        sessionId: "s1",
        updatedAt: Date.now(),
        authProfileOverride: "anthropic:g1-only",
        authProfileOverrideSource: source,
      } as SessionEntry;
      const chosen = await resolveSessionAuthProfileOverride({
        cfg: {},
        provider: "anthropic",
        agentDir,
        sessionEntry,
      });
      expect(chosen).not.toBe("anthropic:g1-only");
    });
  }

  it("keeps it in a G1 chat", async () => {
    const sessionEntry = {
      sessionId: "s1",
      updatedAt: Date.now(),
      authProfileOverride: "anthropic:g1-only",
      authProfileOverrideSource: "auto",
    } as SessionEntry;
    const chosen = await resolveSessionAuthProfileOverride({
      cfg: {},
      provider: "anthropic",
      agentDir,
      sessionEntry,
      poolId: "g1",
    });
    expect(chosen).toBe("anthropic:g1-only");
  });
});

describe("a session whose route names an account", () => {
  const settle = async (entry: Partial<SessionEntry>, routeProfileId?: string) => {
    const sessionEntry = { sessionId: "s1", updatedAt: Date.now(), ...entry } as SessionEntry;
    const chosen = await resolveSessionAuthProfileOverride({
      cfg: {},
      provider: "openai",
      agentDir,
      sessionEntry,
      sessionStore: { "agent:default:main": sessionEntry },
      sessionKey: "agent:default:main",
      ...(routeProfileId ? { routeProfileId } : {}),
    });
    return { chosen, row: sessionEntry.authProfileOverride };
  };

  it("gets no other account placed over it", async () => {
    expect(await settle({})).toEqual({ chosen: "openai:b", row: "openai:b" });
    expect(await settle({}, "openai:named")).toEqual({ chosen: undefined, row: undefined });
  });

  it("keeps the account it already has", async () => {
    const placed = { authProfileOverride: "openai:b", authProfileOverrideSource: "auto" } as const;
    expect(await settle(placed, "openai:named")).toEqual({ chosen: "openai:b", row: "openai:b" });
  });

  it("drops an account it can't use, and gets none in its place", async () => {
    const gone = { authProfileOverride: "openai:gone", authProfileOverrideSource: "auto" } as const;
    expect(await settle(gone, "openai:named")).toEqual({ chosen: undefined, row: undefined });
  });
});

describe("a chat whose saved model names an account", () => {
  const MOVED = { providerOverride: "openai", modelOverride: "mock-1@openai:named", modelAccountByArc: true } as const;

  /** Settles one turn on `mock-1`, in a Default Pool that lists `openai:b` before the named account. */
  const settle = async (
    entry: Partial<SessionEntry>,
    options: {
      store?: Record<string, unknown>;
      turn?: Partial<Parameters<typeof resolveSessionAuthProfileOverride>[0]>;
    } = {},
  ) => {
    fs.writeFileSync(
      path.join(agentDir, "auth-profiles.json"),
      JSON.stringify({
        version: 1,
        profiles: {
          "openai:b": { type: "api_key", provider: "openai", key: "test-b" }, // secret-scan-ok -- inert test fixture
          "openai:named": { type: "api_key", provider: "openai", key: "test-named" }, // secret-scan-ok -- inert test fixture
        },
        ...options.store,
      }),
      "utf8",
    );
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["openai:b", "openai:named"],
      strategy: { kind: "inherit" },
      placement: "fill",
    });
    const sessionEntry = { sessionId: "s1", updatedAt: Date.now(), ...entry } as SessionEntry;
    const chosen = await resolveSessionAuthProfileOverride({
      cfg: {},
      provider: "openai",
      modelId: "mock-1",
      agentDir,
      sessionEntry,
      sessionStore: { "agent:default:main": sessionEntry },
      sessionKey: "agent:default:main",
      poolId: DEFAULT_ACCOUNT_POOL_ID,
      ...options.turn,
    });
    return {
      chosen,
      row: sessionEntry.authProfileOverride,
      model: sessionEntry.modelOverride,
      move: sessionEntry.authProfileMove,
      fastModeFor: sessionEntry.fastModeFor?.accounts,
    };
  };

  it.each([false, true])("runs on it, with none placed on its row (a turn that saves nothing: %s)", async (reads) => {
    expect(await settle(MOVED, { turn: { preserveStoredOverride: reads } })).toMatchObject({
      chosen: "openai:named",
      row: undefined,
      model: MOVED.modelOverride,
    });
  });

  it.each(["auto", "user"] as const)("stays on the account it already has: %s", async (source) => {
    const own = { ...MOVED, authProfileOverride: "openai:b", authProfileOverrideSource: source };
    expect(await settle(own)).toMatchObject({ chosen: "openai:b", row: "openai:b" });
  });

  it("leaves a turn to the account its own route or job names", async () => {
    expect((await settle(MOVED, { turn: { routeProfileId: "openai:b" } })).chosen).toBeUndefined();
    expect((await settle(MOVED, { turn: { turnNamesAccount: true } })).chosen).toBe("openai:b");
  });

  it("runs on it when the saved model carries its provider", async () => {
    const written = { modelOverride: "openai/mock-1@openai:named" };
    expect(await settle(written)).toMatchObject({ chosen: "openai:named", row: undefined });
  });

  it("gives a thread the account in its parent's model", async () => {
    const turn = { parentModelAccountId: "openai:named" };
    expect(await settle({}, { turn })).toMatchObject({ chosen: "openai:named", row: undefined });
  });

  it("is still handed it at its limit: the run leaves it and writes where the chat went", async () => {
    const usageStats = { "openai:named": { cooldownUntil: Date.now() + 3_600_000 } };
    expect(await settle(MOVED, { store: { usageStats } })).toMatchObject({ chosen: "openai:named", row: undefined });
  });

  it("is placed on another one while that account is off in Arc, with the move on its row", async () => {
    const arcUse = { "openai:named": { allowed: false, by: "operator", at: "2026-12-01T00:00:00.000Z" } };
    const fast = { fastMode: true, fastModeCostShown: true as const };
    expect(await settle({ ...MOVED, ...fast }, { store: { arcUse } })).toMatchObject({
      chosen: "openai:b",
      row: "openai:b",
      move: { from: "openai:named", to: "openai:b", cause: "unavailable" },
      fastModeFor: ["openai:named"],
    });
  });

  it("gives up one that is only when picked, for another that is on for Chat", async () => {
    const accountPlace = { "openai:b": "routable", "openai:named": "not_routable" };
    expect(await settle(MOVED, { store: { accountPlace } })).toMatchObject({
      chosen: "openai:b",
      row: "openai:b",
      model: "mock-1",
    });
  });
});

describe("a reconnect onto a new id keeps the old row's pools (review P1-1 wiring)", () => {
  it("puts the new id in G1 beside the old one, not in Default", async () => {
    // The reconcile placed the new row in Default before the connect settled.
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["openai:b", "anthropic:new-row"],
      strategy: { kind: "inherit" },
    });
    const result = await settleOAuthConnect({
      provider: "anthropic",
      originProfileId: "anthropic:g1-only",
      stored: {
        profileId: "anthropic:new-row",
        created: true,
        store: { version: 1, profiles: {} } as AuthProfileStore,
      },
      expiresAt: Date.now() + 60_000,
      log: { info: () => {}, warn: () => {} } as never,
    });
    expect(result.ok).toBe(true);
    expect(readAccountPool("g1")?.accountOrder).toEqual(["anthropic:g1-only", "anthropic:new-row"]);
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(["openai:b"]);
  });
});
