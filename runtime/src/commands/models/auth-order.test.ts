/**
 * `models auth order get/set/clear` on real stores: the auth store, the pools in routing.db and
 * `resolveAuthProfileOrder`. Only the config load is replaced.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveAgentDir, resolveDefaultAgentId } from "../../agents/agent-scope.js";
import { resolveAuthProfileOrder } from "../../agents/auth-profiles/order.js";
import { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore } from "../../agents/auth-profiles/store.js";
import { DEFAULT_ACCOUNT_POOL_ID, writeAccountPool } from "../../agents/routing/pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import type { RuntimeEnv } from "../../runtime.js";
import { modelsAuthOrderClearCommand, modelsAuthOrderGetCommand, modelsAuthOrderSetCommand } from "./auth-order.js";

vi.mock("./load-config.js", () => ({ loadModelsConfig: async () => ({}) }));

const WORK = "anthropic:work";
const HOME = "anthropic:home";
const OPENAI = "openai:main";
const PROVIDER = { provider: "anthropic" };
const ENV_KEYS = ["PLAYER_ONE_AUTH_SINGLE_STORE", "PLAYER_ONE_STATE_DIR", "PLAYER_ONE_AGENT_DIR"] as const;

let dir = "";
let agentDir = "";
let saved: Array<[string, string | undefined]> = [];
let lines: string[] = [];
const runtime = {
  log: (...args: unknown[]) => lines.push(args.join(" ")),
  error: vi.fn(),
  exit: vi.fn(),
} as unknown as RuntimeEnv;

function readStore() {
  clearRuntimeAuthProfileStoreSnapshots();
  return ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
}
const storedList = () => readStore().order?.anthropic;
const triedOrder = () => resolveAuthProfileOrder({ cfg: {}, store: readStore(), provider: "anthropic" });

function setPool(id: string, name: string, accountOrder: string[]): void {
  const isDefault = id === DEFAULT_ACCOUNT_POOL_ID;
  writeAccountPool({ id, name, isDefault, accountOrder, strategy: { kind: "inherit" } });
}

beforeEach(() => {
  lines = [];
  saved = ENV_KEYS.map((key) => [key, process.env[key]]);
  dir = mkdtempSync(path.join(tmpdir(), "models-auth-order-"));
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  process.env.PLAYER_ONE_STATE_DIR = dir;
  delete process.env.PLAYER_ONE_AGENT_DIR;
  agentDir = resolveAgentDir({}, resolveDefaultAgentId({}));
  expect(agentDir.startsWith(dir)).toBe(true);
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    path.join(agentDir, "auth-profiles.json"),
    JSON.stringify({
      version: 1,
      profiles: {
        [WORK]: { type: "api_key", provider: "anthropic", key: "test-work" }, // secret-scan-ok -- inert test fixture
        [HOME]: { type: "api_key", provider: "anthropic", key: "test-home" }, // secret-scan-ok -- inert test fixture
        [OPENAI]: { type: "api_key", provider: "openai", key: "test-openai" }, // secret-scan-ok -- inert test fixture
      },
      order: { anthropic: [WORK, HOME] },
    }),
    "utf8",
  );
  closeRoutingStore();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(path.join(dir, "1p.db"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
});

afterEach(() => {
  closeRoutingStore();
  closePlayerOneDb();
  setRoutingDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  clearRuntimeAuthProfileStoreSnapshots();
  for (const [key, value] of saved) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("models auth order, with account pools stored", () => {
  beforeEach(() => {
    setPool(DEFAULT_ACCOUNT_POOL_ID, "Default Pool", [HOME, OPENAI, WORK]);
    setPool("studio", "Studio", [WORK]);
  });

  it("set changes nothing, and says where the order is changed", async () => {
    await expect(modelsAuthOrderSetCommand({ ...PROVIDER, order: [HOME, WORK] }, runtime)).rejects.toThrow(
      /Nothing was changed.*Default Pool: anthropic:home, anthropic:work.*Accounts & Pools/su,
    );
    expect(storedList()).toEqual([WORK, HOME]);
    expect(triedOrder()).toEqual([HOME, WORK]);
  });

  it("get shows each pool's order, and says chats follow it instead of the stored list", async () => {
    await modelsAuthOrderGetCommand(PROVIDER, runtime);
    expect(lines).toContain("Default Pool: anthropic:home, anthropic:work");
    expect(lines).toContain("Studio: anthropic:work");
    expect(lines.find((line) => line.includes("anthropic:work, anthropic:home"))).toContain(
      "chats follow their account pool's order instead",
    );
  });

  it("get --json carries each pool's order", async () => {
    await modelsAuthOrderGetCommand({ ...PROVIDER, json: true }, runtime);
    expect(JSON.parse(lines.join("\n"))).toMatchObject({
      orderFrom: "pools",
      order: [WORK, HOME],
      pools: [
        { poolId: "default", poolName: "Default Pool", order: [HOME, WORK] },
        { poolId: "studio", poolName: "Studio", order: [WORK] },
      ],
    });
  });

  it("clear removes the stored list and says the pools' order stays", async () => {
    await modelsAuthOrderClearCommand(PROVIDER, runtime);
    expect(storedList()).toBeUndefined();
    expect(triedOrder()).toEqual([HOME, WORK]);
    expect(lines.join("\n")).toContain("Default Pool: anthropic:home, anthropic:work");
  });
});

describe("models auth order, with no pool stored", () => {
  it("set writes the list, and accounts are tried in it", async () => {
    await modelsAuthOrderSetCommand({ ...PROVIDER, order: [HOME, WORK] }, runtime);
    expect(storedList()).toEqual([HOME, WORK]);
    expect(triedOrder()).toEqual([HOME, WORK]);
    expect(lines).toContain("Order override: anthropic:home, anthropic:work");
  });
});

describe("models auth order, when the pools can't be read", () => {
  beforeEach(() => {
    // A folder where the file belongs: the store can't open.
    mkdirSync(path.join(dir, "unreadable.db"));
    setRoutingDbPathForTests(path.join(dir, "unreadable.db"));
  });

  it("get says the order is unknown and names the page", async () => {
    await modelsAuthOrderGetCommand(PROVIDER, runtime);
    expect(lines.join("\n")).toMatch(/order accounts are tried in is unknown.*Accounts & Pools/su);
  });

  it("set changes nothing, says so and names the page", async () => {
    await expect(modelsAuthOrderSetCommand({ ...PROVIDER, order: [HOME, WORK] }, runtime)).rejects.toThrow(
      /Nothing was changed.*couldn't be read.*Accounts & Pools/su,
    );
    expect(storedList()).toEqual([WORK, HOME]);
  });
});
