import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeAuthProfileStoreSnapshots } from "../agents/auth-profiles/store.js";
import { setProvidersDbPathForTests, upsertProvider } from "../agents/providers/store.js";
import { DEFAULT_ACCOUNT_POOL_ID, writeAccountPool } from "../agents/routing/pools-store.js";
import { setRoutingDbPathForTests } from "../agents/routing/store.js";
import { runInTurnUseScope } from "../agents/turn-use-scope.js";
import type { PlayerOneConfig } from "../config/config.js";
import { placeKindRows } from "../test-utils/kind-lists.js";
import { loadEmbeddingProvider } from "./binding.js";
import { embeddingKindOrder } from "./kind.js";
import { createEmbeddingProvider } from "./provider.js";

/** The operator's switches hold for a local Ollama's embeddings, over the real accounts and providers stores. */

const MODEL = "local-embed-fixture";
const ROW = `ollama/${MODEL}`;
const config = {
  models: { providers: { ollama: { baseUrl: "http://127.0.0.1:11434", models: [] } } },
} as unknown as PlayerOneConfig;

describe("a local Ollama's switches and embeddings", () => {
  let root: string;
  let agentDir: string;
  let savedSingleStore: string | undefined;
  const fetchMock = vi.fn();

  function writeAccount(extra: Record<string, unknown> = {}): void {
    fs.writeFileSync(
      path.join(agentDir, "auth-profiles.json"),
      JSON.stringify({
        version: 1,
        profiles: { "ollama:default": { type: "api_key", provider: "ollama", key: "ollama-local" } }, // secret-scan-ok: the local stand-in key
        ...extra,
      }),
      "utf8",
    );
    clearRuntimeAuthProfileStoreSnapshots();
  }

  function switchProvider(enabled: boolean): void {
    upsertProvider(
      { id: "ollama", type: "ollama", baseUrl: "http://127.0.0.1:11434", api: "ollama", enabled, discovery: true },
      "operator",
    );
  }

  const open = (provider: string, model = MODEL) => createEmbeddingProvider({ config, agentDir, provider, model });

  beforeEach(async () => {
    savedSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ollama-switches-"));
    agentDir = path.join(root, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    setProvidersDbPathForTests(path.join(root, "providers.db"));
    // A store of the case's own: a pool it writes fences no other case.
    setRoutingDbPathForTests(path.join(root, "routing.db"));
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    await placeKindRows({ embedding: [ROW] });
  });

  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    setProvidersDbPathForTests(null);
    setRoutingDbPathForTests(null);
    if (savedSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = savedSingleStore;
    }
    vi.unstubAllGlobals();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("serves a new index and a built one while it is on, with an account and with none", async () => {
    expect((await open("auto", "")).provider).toMatchObject({ id: "ollama", model: MODEL });
    writeAccount();
    switchProvider(true);
    expect((await open("auto", "")).provider).toMatchObject({ id: "ollama", model: MODEL });
    const built = await loadEmbeddingProvider({ cfg: config, agentDir, binding: { provider: "ollama", model: MODEL } });
    expect(built.provider).toMatchObject({ id: "ollama", model: MODEL });
  });

  it.each([
    ["the provider, with no account stored", () => switchProvider(false)],
    [
      "the provider, with its account on",
      () => {
        writeAccount();
        switchProvider(false);
      },
    ],
    ["its only account", () => writeAccount({ operatorDisabled: { "ollama:default": { setAt: 1_700_000_000_000 } } })],
  ])("embeds nothing with %s switched off", async (_what, switchOff) => {
    switchOff();
    expect((await open("auto", "")).provider).toBeNull();
    const named = await open("ollama");
    expect(named.provider).toBeNull();
    expect(named.unavailable).toMatchObject({ reason: "switched-off", provider: "ollama" });
    const built = await loadEmbeddingProvider({ cfg: config, agentDir, binding: { provider: "ollama", model: MODEL } });
    expect(built.provider).toBeNull();
    expect(built.unavailable).toMatchObject({ reason: "index-bound", model: MODEL });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe("with an account pool that does not hold its account", () => {
    const OTHER = "openai:default";
    const pool = (id: string) =>
      writeAccountPool({
        id,
        name: id,
        isDefault: id === DEFAULT_ACCOUNT_POOL_ID,
        accountOrder: [OTHER],
        strategy: { kind: "inherit" },
      });
    const accounts = (off: boolean) =>
      writeAccount(off ? { operatorDisabled: { "ollama:default": { setAt: 1_700_000_000_000 } } } : {});
    const expectNothingSent = async () => {
      const named = await open("ollama");
      expect(named.provider).toBeNull();
      expect((await open("auto", "")).provider).toBeNull();
      const built = await loadEmbeddingProvider({
        cfg: config,
        agentDir,
        binding: { provider: "ollama", model: MODEL },
      });
      expect(built.provider).toBeNull();
      expect(built.unavailable).toMatchObject({ reason: "index-bound", model: MODEL });
      expect(fetchMock).not.toHaveBeenCalled();
      return named.unavailable?.reason;
    };

    it.each([true, false])("embeds nothing in a chat on a named pool (its account off: %s)", async (off) => {
      accounts(off);
      pool("studio");
      const reason = await runInTurnUseScope(
        { unattended: false, outside: false, poolId: "studio" },
        expectNothingSent,
      );
      expect(reason).toBe("not-in-pool");
    });

    it.each([true, false])("embeds nothing outside a chat, on Default Pool (its account off: %s)", async (off) => {
      accounts(off);
      pool(DEFAULT_ACCOUNT_POOL_ID);
      await expectNothingSent();
    });
  });

  it("shows its row as one that cannot serve while the provider is switched off", () => {
    switchProvider(false);
    const order = embeddingKindOrder({ cfg: config, agentDir, blockOf: () => "not-connected" });
    const row = [...order.routable, ...order.notRoutable].find((state) => state.row.key === ROW);
    expect(row?.kept).toMatchObject({ drop: "provider_unavailable" });
    expect(order.candidates.map((candidate) => candidate.key)).not.toContain(ROW);
  });
});
