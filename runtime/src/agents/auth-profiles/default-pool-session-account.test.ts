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
