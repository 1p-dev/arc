/**
 * Which provider serves a job follows the account pool of the chat it is for: the pool's accounts and switches judge
 * the rows, its order comes first, and Default Pool has no say in a chat on another pool. With no chat, Default decides.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RoutingKind } from "../../canon/routing-kinds.js";
import { embeddingKindOrder } from "../../embeddings/kind.js";
import { mediaKindOrder } from "../../media-understanding/media-kind.js";
import type { MediaUnderstandingProvider } from "../../media-understanding/types.js";
import { closePlayerOneDb } from "../../player-one-db/database.js";
import { callListeningKindOrder } from "../../voice/call-listening-kind.js";
import { realtimeKindOrder } from "../../voice/realtime-kind.js";
import { PRODUCTION_SEARCH_SOURCES } from "../../web-search/search-kind.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { pdfReadingKindOrder } from "../tools/pdf-kind.js";
import { runForSandboxedReader, runInTurnUseScope } from "../turn-use-scope.js";
import { describeKindPoolRefusal } from "./kind-pool-refusal.js";
import type { KindOrder } from "./kind-resolver.js";
import { kindAccountFacts, productionKindSources } from "./kind-sources.js";
import { resetRoutingDbDegradedWarnForTests, ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL } from "./pool-fence-seen.js";
import { UNREADABLE_ACCOUNT_POOL_ID, writeAccountPool } from "./pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "./store.js";

const INSIDE = { unattended: false, outside: false };

/** OpenAI's one account is G1's, Google's one is Default's. */
const STORE: AuthProfileStore = {
  version: 1,
  profiles: {
    "openai:g1": { type: "api_key", provider: "openai", key: "fixture-g1" }, // secret-scan-ok: inert fixture
    "google:default": { type: "api_key", provider: "google", key: "fixture-default" }, // secret-scan-ok: inert fixture
  },
};

const connected = { blockOf: () => undefined, authStore: STORE };
const transcriber = { id: "openai", capabilities: ["audio"], transcribeAudio: async () => ({ text: "" }) };
const registry = new Map([["openai", transcriber as unknown as MediaUnderstandingProvider]]);

const ORDERS: ReadonlyArray<[RoutingKind, () => KindOrder]> = [
  ["image-description", () => mediaKindOrder("image-description", { cfg: {}, ...connected })],
  ["transcription", () => mediaKindOrder("transcription", { cfg: {}, ...connected, registry })],
  ["pdf-reading", () => pdfReadingKindOrder({ cfg: {}, ...connected })],
  ["embedding", () => embeddingKindOrder({ cfg: {}, ...connected })],
  ["realtime", () => realtimeKindOrder({ cfg: {}, connected: ["openai"], authStore: STORE })],
  ["call-listening", () => callListeningKindOrder({ cfg: {}, connected: ["openai"], authStore: STORE })],
];

function writePool(id: string, name: string, accountOrder: string[], off?: RoutingKind) {
  writeAccountPool({
    id,
    name,
    isDefault: id === "default",
    accountOrder,
    strategy: { kind: "inherit" },
    ...(off ? { disabledKinds: { [off]: true } } : {}),
  });
}

const inPool = <T>(poolId: string, fn: () => T): T => runInTurnUseScope({ ...INSIDE, poolId }, fn);
const providersOf = (order: KindOrder) => new Set(order.candidates.map((row) => row.provider));

describe("the provider of a job follows the chat's account pool", () => {
  let root = "";

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "kind-pool-"));
    closePlayerOneDb();
    resetRoutingDbDegradedWarnForTests();
    setRoutingDbPathForTests(path.join(root, "routing.db"));
    writePool("default", "Default Pool", ["google:default"]);
    writePool("g1", "G1", ["openai:g1"]);
  });

  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    closePlayerOneDb();
    resetRoutingDbDegradedWarnForTests();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each(ORDERS)("%s: serves on a provider only the chat's pool holds, and on none of Default's", (_kind, order) => {
    const providers = inPool("g1", () => providersOf(order()));
    expect(providers).toContain("openai");
    expect(providers).not.toContain("google");
  });

  it.each(ORDERS)("%s: a use switched off in Default Pool still serves in another pool", (kind, order) => {
    writePool("default", "Default Pool", ["google:default", "openai:g1"], kind);
    expect(inPool("g1", () => providersOf(order()))).toContain("openai");
    expect(inPool("default", () => providersOf(order()))).not.toContain("openai");
  });

  it.each(ORDERS)(
    "%s: a use switched off in the chat's pool serves nothing there, whatever Default says",
    (kind, order) => {
      writePool("default", "Default Pool", ["google:default", "openai:g1"]);
      writePool("g1", "G1", ["openai:g1"], kind);
      expect(inPool("g1", () => providersOf(order()))).not.toContain("openai");
      expect(inPool("default", () => providersOf(order()))).toContain("openai");
    },
  );

  it.each(ORDERS)("%s: with no chat, Default Pool decides as before", (_kind, order) => {
    expect(providersOf(order())).not.toContain("openai");
    writePool("default", "Default Pool", ["openai:g1"]);
    expect(providersOf(order())).toContain("openai");
  });

  it.each(ORDERS)("%s: no stored account serves while the chat's pools can't be read", (_kind, order) => {
    writePool("default", "Default Pool", ["google:default", "openai:g1"]);
    const providers = inPool(UNREADABLE_ACCOUNT_POOL_ID, () => providersOf(order()));
    expect(providers).not.toContain("openai");
    expect(providers).not.toContain("google");
  });

  it("takes the pool of the turn a caller hands in, and never moves a run to another pool", () => {
    const turnContext = { ...INSIDE, poolId: "g1" };
    const order = () => realtimeKindOrder({ cfg: {}, connected: ["openai"], authStore: STORE, turnContext });
    expect(providersOf(order())).toContain("openai");
    expect(inPool("default", () => providersOf(order()))).not.toContain("openai");
  });

  it("judges the place of the chat's own accounts: one kept out in another pool keeps nothing out here", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai:default": { type: "api_key", provider: "openai", key: "fixture-default" }, // secret-scan-ok: inert fixture
        "openai:g1": { type: "api_key", provider: "openai", key: "fixture-g1" }, // secret-scan-ok: inert fixture
      },
      accountKindPlaces: {
        "openai:default": { places: { "image-description": "routable" } },
        "openai:g1": { places: { "image-description": "not_routable" } },
      },
    };
    writePool("default", "Default Pool", ["openai:default"]);
    const reason = () =>
      kindAccountFacts({ kind: "image-description", authStore: store }).accountReason({ provider: "openai" });
    expect(inPool("g1", reason)).toBe("placed_not_routable");
    expect(inPool("default", reason)).toBeUndefined();
  });

  it("tries the chat's own pool's providers first", () => {
    writePool("default", "Default Pool", ["google:default", "openai:g1"]);
    writePool("g1", "G1", ["openai:g1", "google:default"]);
    const order = () => productionKindSources("spoken-replies", { authStore: STORE }).providerOrder().slice(0, 2);
    expect(inPool("g1", order)).toEqual(["openai", "google"]);
    expect(inPool("default", order)).toEqual(["google", "openai"]);
    expect(order()).toEqual(["google", "openai"]);
  });

  it("keeps web search's installation order on Default Pool and with no chat", () => {
    const before = PRODUCTION_SEARCH_SOURCES.providerOrder();
    expect(inPool("default", PRODUCTION_SEARCH_SOURCES.providerOrder)).toEqual(before);
  });

  it("says why the pool is the reason, with the fix for its own person and nothing of the pools for an outsider", () => {
    const refusal = () => describeKindPoolRefusal("web-search");
    expect(refusal()).toBeUndefined();
    expect(inPool("g1", refusal)).toBeUndefined();
    expect(inPool(UNREADABLE_ACCOUNT_POOL_ID, refusal)).toBe(ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL);

    writePool("g1", "G1", ["openai:g1"], "web-search");
    expect(inPool("g1", refusal)).toContain("Web search is switched off in this chat's account pool, G1.");
    const outsider = (poolId: string) => runInTurnUseScope({ unattended: false, outside: true, poolId }, refusal);
    expect(outsider("g1")).not.toContain("G1");
    expect(outsider(UNREADABLE_ACCOUNT_POOL_ID)).not.toMatch(/pool/i);
  });

  it("never names the pool to a sandboxed session, in the refusal or in a row's reason", () => {
    writePool("g1", "G1", ["openai:g1"], "image-description");
    const refusal = () => describeKindPoolRefusal("image-description");
    const rowReason = () =>
      kindAccountFacts({ kind: "image-description", authStore: STORE }).modelUnserved?.({
        key: "openai/gpt-5",
        provider: "openai",
      });
    for (const words of [refusal, rowReason]) {
      expect(inPool("g1", words)).toContain("G1");
      const sandboxed = inPool("g1", () => runForSandboxedReader(words));
      expect(sandboxed).toBeTruthy();
      expect(sandboxed).not.toContain("G1");
    }
  });
});
