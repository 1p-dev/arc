/**
 * Side calls follow the chat's account pool: the provider access seam reads the pool the turn pays from
 * (`TurnUseContext.poolId`) and hands its selector that pool's list, so a call inside a chat on one pool never takes an
 * account the pool does not hold. When the pool holds none of the provider's accounts the answer is `not-in-pool`
 * (never `not-connected`), naming the account and the pool; the call never reaches into another pool. Every case runs
 * for a named pool (`g1`) and for Default Pool, the lesson of the 15 Dec fence.
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLAYER_ONE_VOICE_PROFILE_ID, PLAYER_ONE_VOICE_PROVIDER_ID } from "../../canon/player-one-voice.js";
import { closePlayerOneDb } from "../../player-one-db/database.js";
import { resolveAuthProfileOrder } from "../auth-profiles/order.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { resolveApiKeyForProvider } from "../model-auth.js";
import * as poolFenceSeen from "../routing/pool-fence-seen.js";
import * as poolsStore from "../routing/pools-store.js";
import { setRoutingDbPathForTests } from "../routing/store.js";
import { OUTSIDE_ANY_TURN, runInTurnUseScope } from "../turn-use-scope.js";
import {
  productionProviderAccessDeps,
  type ProviderAccessDeps,
  providerAccessDepsForStore,
  providerAccessStatus,
  resolveProviderAccess,
} from "./provider-access.js";

const DEFAULT_KEY = "fixture-default-key"; // secret-scan-ok: inert fixture
const G1_KEY = "fixture-g1-key"; // secret-scan-ok: inert fixture
const INSIDE = { outside: false, unattended: false };
const OUTSIDER = { outside: true, unattended: false };

function writePool(id: string, name: string, accountOrder: string[], disabledKinds?: { [kind: string]: true }) {
  poolsStore.writeAccountPool({
    id,
    name,
    isDefault: id === poolsStore.DEFAULT_ACCOUNT_POOL_ID,
    accountOrder,
    strategy: { kind: "inherit" },
    ...(disabledKinds ? { disabledKinds } : {}),
  } as Parameters<typeof poolsStore.writeAccountPool>[0]);
}

/** Brave has a Default-only account and a G1 one; Typesafe has a Default-only account and nothing in G1. */
function store(extra?: Partial<AuthProfileStore>): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "brave:default": { type: "api_key", provider: "brave", key: DEFAULT_KEY },
      "brave:g1": { type: "api_key", provider: "brave", key: G1_KEY },
      "typesafe:default": { type: "api_key", provider: "typesafe", key: DEFAULT_KEY },
    },
    ...extra,
  } as AuthProfileStore;
}

function seedPools(opts?: { g1Kinds?: { [kind: string]: true } }) {
  writePool("default", "Default Pool", ["brave:default", "typesafe:default"]);
  writePool("g1", "G1", ["brave:g1"], opts?.g1Kinds);
}

function deps(held: AuthProfileStore): ProviderAccessDeps {
  return {
    ...productionProviderAccessDeps,
    authStore: () => held,
    providerRow: () => undefined,
    resolveKey: async ({ profileId }) => (profileId === "brave:g1" ? G1_KEY : DEFAULT_KEY),
  };
}

describe("the provider access seam follows the turn's account pool", () => {
  let dir = "";

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "p1-seam-pool-"));
    closePlayerOneDb();
    poolFenceSeen.resetRoutingDbDegradedWarnForTests();
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
  });

  afterEach(() => {
    setRoutingDbPathForTests(null);
    closePlayerOneDb();
    poolFenceSeen.resetRoutingDbDegradedWarnForTests();
    rmSync(dir, { recursive: true, force: true });
  });

  it("takes the account the chat's pool holds: G1's own, and Default's for a Default chat", () => {
    seedPools();
    expect(
      providerAccessStatus(
        { provider: "brave", kind: "web-search", turnContext: { ...INSIDE, poolId: "g1" } },
        deps(store()),
      ),
    ).toMatchObject({ ok: true, profileId: "brave:g1" });
    expect(
      providerAccessStatus(
        { provider: "brave", kind: "web-search", turnContext: { ...INSIDE, poolId: "default" } },
        deps(store()),
      ),
    ).toMatchObject({ ok: true, profileId: "brave:default" });
  });

  it("answers not-in-pool, naming the account and the pool, when G1 holds none of the provider's accounts", () => {
    seedPools();
    const answer = providerAccessStatus(
      { provider: "typesafe", kind: "judgement", turnContext: { ...INSIDE, poolId: "g1" } },
      deps(store()),
    );
    expect(answer).toMatchObject({ ok: false, reason: "not-in-pool", profileId: "typesafe:default" });
    const message = (answer as { message?: string }).message ?? "";
    expect(message).toContain("TypeSafe (API key)");
    expect(message).toContain("G1");
    expect(message).not.toMatch(/not connected/i);
    // A provider with no account at all is still not-connected, never not-in-pool.
    expect(
      providerAccessStatus(
        { provider: "tavily", kind: "web-search", turnContext: { ...INSIDE, poolId: "g1" } },
        deps(store()),
      ),
    ).toMatchObject({ ok: false, reason: "not-connected" });
  });

  it("answers not-in-pool in a Default chat for an account only G1 holds, never taking G1's", () => {
    seedPools();
    const held = store({ profiles: { "xai:g1": { type: "api_key", provider: "xai", key: G1_KEY } } as never });
    writePool("g1", "G1", ["brave:g1", "xai:g1"]);
    const answer = providerAccessStatus(
      { provider: "xai", kind: "image-generation", turnContext: { ...INSIDE, poolId: "default" } },
      deps({ ...store(), profiles: { ...store().profiles, ...held.profiles } }),
    );
    expect(answer).toMatchObject({ ok: false, reason: "not-in-pool", profileId: "xai:g1" });
    expect((answer as { message?: string }).message).toContain("Default Pool");
  });

  it("is the reason only for an outsider's turn: no account, no pool", () => {
    seedPools();
    for (const poolId of ["g1", "default"]) {
      const answer = providerAccessStatus(
        { provider: "typesafe", kind: "judgement", turnContext: { ...OUTSIDER, poolId } },
        deps(store()),
      );
      if (poolId === "g1") {
        expect(answer).toMatchObject({ ok: false, reason: "not-in-pool" });
        expect((answer as { message?: string }).message).toBe("This isn't in this chat's account pool.");
      } else {
        // Default holds Typesafe's account: an outsider's turn on Default is served, as before.
        expect(answer).toMatchObject({ ok: true, profileId: "typesafe:default" });
      }
    }
    // Default refusing an account only G1 holds tells an outsider the reason only, too.
    const held = { ...store().profiles, "xai:g1": { type: "api_key", provider: "xai", key: G1_KEY } };
    writePool("g1", "G1", ["brave:g1", "xai:g1"]);
    const onDefault = providerAccessStatus(
      { provider: "xai", kind: "image-generation", turnContext: { ...OUTSIDER, poolId: "default" } },
      deps({ ...store(), profiles: held } as AuthProfileStore),
    );
    expect(onDefault).toMatchObject({ ok: false, reason: "not-in-pool" });
    expect((onDefault as { message?: string }).message).toBe("This isn't in this chat's account pool.");
  });

  it("serves a managed-infrastructure key in Default, as the account order does, and never in G1", () => {
    seedPools();
    // A single-pool install: no pool row holds a managed-infrastructure key, and Default's account order (the one chat's
    // selector reads) offers it beside its list.
    const held = store({
      profiles: {
        ...store().profiles,
        "tavily:managed": {
          type: "api_key",
          provider: "tavily",
          key: DEFAULT_KEY,
          metadata: { vaultManaged: "managed-infrastructure-tavily" },
        },
      },
    } as never);
    for (const kind of ["web-search", "judgement"] as const) {
      expect(
        providerAccessStatus({ provider: "tavily", kind, turnContext: { ...INSIDE, poolId: "default" } }, deps(held)),
      ).toMatchObject({ ok: true, profileId: "tavily:managed" });
      expect(
        runInTurnUseScope({ ...INSIDE, poolId: "default" }, () =>
          providerAccessStatus({ provider: "tavily", kind }, deps(held)),
        ),
      ).toMatchObject({ ok: true, profileId: "tavily:managed" });
      expect(
        providerAccessStatus({ provider: "tavily", kind, turnContext: { ...INSIDE, poolId: "g1" } }, deps(held)),
      ).toMatchObject({ ok: false, reason: "not-in-pool" });
    }
  });

  describe("Player One Voice, the included transcription", () => {
    const VOICE_KEY = "fixture-voice-key"; // secret-scan-ok: inert fixture
    const held = () =>
      store({
        profiles: {
          ...store().profiles,
          [PLAYER_ONE_VOICE_PROFILE_ID]: {
            type: "api_key",
            provider: PLAYER_ONE_VOICE_PROVIDER_ID,
            key: VOICE_KEY,
            metadata: { vaultManaged: "managed-infrastructure-groq" },
          },
        },
        accountKindPlaces: { [PLAYER_ONE_VOICE_PROFILE_ID]: { places: { transcription: "routable" } } },
      } as never);
    const ask = (poolId: string, turn = INSIDE) =>
      resolveProviderAccess(
        {
          provider: PLAYER_ONE_VOICE_PROVIDER_ID,
          kind: "transcription",
          automatic: true,
          turnContext: { ...turn, poolId },
        },
        { ...providerAccessDepsForStore(held()), providerRow: () => undefined },
      );

    beforeEach(() => {
      vi.stubEnv("PLAYER_ONE_VOICE_BASE_URL", "");
      seedPools();
    });
    afterEach(() => vi.unstubAllEnvs());

    it("serves a chat on any pool, its key included, though no pool lists it", async () => {
      for (const poolId of ["g1", "default"]) {
        for (const turn of [INSIDE, OUTSIDER]) {
          expect(await ask(poolId, turn)).toMatchObject({
            ok: true,
            profileId: PLAYER_ONE_VOICE_PROFILE_ID,
            apiKey: VOICE_KEY,
          });
        }
      }
    });

    it("is refused in a pool that has transcription switched off", async () => {
      seedPools({ g1Kinds: { transcription: true } });
      expect(await ask("g1")).toMatchObject({ ok: false, reason: "not-in-pool", lacksKind: true });
      // The order holds it back for a caller that names no kind, too.
      expect(resolveAuthProfileOrder({ store: held(), provider: PLAYER_ONE_VOICE_PROVIDER_ID, poolId: "g1" })).toEqual(
        [],
      );
    });

    it("is refused in a pool that no longer exists or can't be read", async () => {
      expect(await ask("gone")).toMatchObject({ ok: false, reason: "not-in-pool" });
      expect(await ask(poolsStore.UNREADABLE_ACCOUNT_POOL_ID)).toMatchObject({ ok: false, reason: "unavailable" });
      const read = vi.spyOn(poolsStore, "readAccountPool").mockImplementation(() => {
        throw new Error("routing.db is busy");
      });
      try {
        expect(await ask("g1")).toMatchObject({ ok: false, reason: "unavailable" });
      } finally {
        read.mockRestore();
      }
    });

    it("never joins a pool's order for chat", () => {
      expect(
        resolveAuthProfileOrder({
          store: held(),
          provider: PLAYER_ONE_VOICE_PROVIDER_ID,
          poolId: "g1",
          routableFor: "chat",
        }),
      ).toEqual([]);
    });
  });

  it("keeps Default when no pool is known: no pool in the context, no turn, a call outside any turn", () => {
    seedPools();
    for (const turnContext of [INSIDE, OUTSIDE_ANY_TURN]) {
      expect(providerAccessStatus({ provider: "brave", kind: "web-search", turnContext }, deps(store()))).toMatchObject(
        {
          ok: true,
          profileId: "brave:default",
        },
      );
    }
  });

  it("reads the pool of the run's scope for a call that passes nothing, and the scope's pool is not widened by what a call passes", () => {
    seedPools();
    const inScope = (poolId: string, passed?: { poolId: string }) =>
      runInTurnUseScope({ ...INSIDE, poolId }, () =>
        providerAccessStatus(
          { provider: "brave", kind: "web-search", ...(passed ? { turnContext: { ...INSIDE, ...passed } } : {}) },
          deps(store()),
        ),
      );
    expect(inScope("g1")).toMatchObject({ ok: true, profileId: "brave:g1" });
    expect(inScope("default")).toMatchObject({ ok: true, profileId: "brave:default" });
    // A call inside a G1 run that passes Default's pool stays in G1: the run's pool is the first known.
    expect(inScope("g1", { poolId: "default" })).toMatchObject({ ok: true, profileId: "brave:g1" });
    expect(inScope("default", { poolId: "g1" })).toMatchObject({ ok: true, profileId: "brave:default" });
  });

  it("never moves a payer into another pool: an account switched off in G1 is not replaced by Default's", () => {
    seedPools();
    const held = store({
      operatorDisabled: { "brave:g1": { by: "operator", at: "2026-12-16T10:00:00.000Z", until: undefined } },
    } as never);
    const answer = providerAccessStatus(
      { provider: "brave", kind: "web-search", turnContext: { ...INSIDE, poolId: "g1" } },
      deps(held),
    );
    expect(answer.ok).toBe(false);
    expect((answer as { profileId?: string }).profileId).not.toBe("brave:default");
  });

  it("never takes Default's account when the pool cannot be read or does not exist", () => {
    seedPools();
    const ask = (poolId: string) =>
      providerAccessStatus(
        { provider: "brave", kind: "web-search", turnContext: { ...INSIDE, poolId } },
        deps(store()),
      );
    // Unreadable: refused as unavailable, a temporary absence that moves nobody into another pool.
    expect(ask(poolsStore.UNREADABLE_ACCOUNT_POOL_ID)).toMatchObject({ ok: false, reason: "unavailable" });
    // A pool that does not exist holds nothing: refused, and the account named is the one that is NOT in it. The
    // sentence names no pool: there is no row to name, and a raw id is never shown.
    const missing = ask("no-such-pool");
    expect(missing).toMatchObject({ ok: false, reason: "not-in-pool" });
    expect((missing as { message?: string }).message).toBe("Brave Search (API key) isn't in this chat's account pool.");
  });

  it("keeps Default's own rule when Default has no row yet: served, as before any pool existed", () => {
    writePool("g1", "G1", ["brave:g1"]);
    expect(
      providerAccessStatus(
        { provider: "typesafe", kind: "judgement", turnContext: { ...INSIDE, poolId: "default" } },
        deps(store()),
      ),
    ).toMatchObject({ ok: true, profileId: "typesafe:default" });
  });

  it("is not-in-pool for a kind the pool has switched off, though it holds the provider's account", () => {
    seedPools({ g1Kinds: { "web-search": true } });
    const off = providerAccessStatus(
      { provider: "brave", kind: "web-search", turnContext: { ...INSIDE, poolId: "g1" } },
      deps(store()),
    );
    expect(off).toMatchObject({ ok: false, reason: "not-in-pool" });
    // The provider is named, never Default's account (`brave:default`), which this pool does not hold.
    expect((off as { message?: string }).message).toBe(
      "Brave Search isn't used for this in this chat's account pool, G1.",
    );
    expect(
      providerAccessStatus(
        { provider: "brave", kind: "image-generation", turnContext: { ...INSIDE, poolId: "g1" } },
        deps(store()),
      ),
    ).toMatchObject({ ok: true, profileId: "brave:g1" });
  });

  it("is not-in-pool in a Default chat for a kind Default has switched off, naming the pool and no kind id", () => {
    writePool("default", "Default Pool", ["brave:default", "typesafe:default"], { "web-search": true });
    writePool("g1", "G1", ["brave:g1"]);
    const off = providerAccessStatus(
      { provider: "brave", kind: "web-search", turnContext: { ...INSIDE, poolId: "default" } },
      deps(store()),
    );
    expect(off).toMatchObject({ ok: false, reason: "not-in-pool" });
    expect((off as { message?: string }).message).toBe(
      "Brave Search isn't used for this in this chat's account pool, Default Pool.",
    );
    expect(
      providerAccessStatus(
        { provider: "brave", kind: "image-generation", turnContext: { ...INSIDE, poolId: "default" } },
        deps(store()),
      ),
    ).toMatchObject({ ok: true, profileId: "brave:default" });
  });

  it("reads one pool: the turn's when it has one, else the pool a caller outside any turn names", () => {
    seedPools();
    const ask = (named: string) =>
      providerAccessStatus({ provider: "brave", kind: "web-search", poolId: named }, deps(store()));
    expect(ask("g1")).toMatchObject({ ok: true, profileId: "brave:g1" });
    expect(ask("default")).toMatchObject({ ok: true, profileId: "brave:default" });
    // A named pool never replaces the turn's, Default's included.
    expect(runInTurnUseScope({ ...INSIDE, poolId: "default" }, () => ask("g1"))).toMatchObject({
      ok: true,
      profileId: "brave:default",
    });
    expect(runInTurnUseScope({ ...INSIDE, poolId: "g1" }, () => ask("default"))).toMatchObject({
      ok: true,
      profileId: "brave:g1",
    });
    // The named pool's refusal is the same reason and sentence as the turn's.
    const typesafe = providerAccessStatus({ provider: "typesafe", kind: "judgement", poolId: "g1" }, deps(store()));
    expect(typesafe).toMatchObject({ ok: false, reason: "not-in-pool" });
  });

  it("a direct key lookup made in a G1 turn takes G1's account, and is refused for a provider G1 does not hold", async () => {
    // The callers that read a key themselves (media, images, one-shot completions, plugins) take the run's pool from the
    // scope as the seam does: G1's own account, never Default's, and the key door's pool refusal otherwise.
    seedPools();
    const held = store();
    await runInTurnUseScope({ ...INSIDE, poolId: "g1" }, async () => {
      await expect(resolveApiKeyForProvider({ provider: "brave", store: held })).resolves.toMatchObject({
        profileId: "brave:g1",
        apiKey: G1_KEY,
      });
      await expect(resolveApiKeyForProvider({ provider: "typesafe", store: held })).rejects.toMatchObject({
        reason: "auth",
        message: "TypeSafe isn't in this chat's account pool, G1.",
      });
    });
    await runInTurnUseScope({ ...INSIDE, poolId: "default" }, async () => {
      await expect(resolveApiKeyForProvider({ provider: "typesafe", store: held })).resolves.toMatchObject({
        profileId: "typesafe:default",
      });
    });
  });

  it("a G1 chat whose only Brave is kept out of web search keeps that refusal, never not-in-pool, and takes no Default account", () => {
    // The pool check asks only whether G1 holds any Brave account; the kind is judged after it. Naming the kind in the
    // pool check would turn this refusal into not-in-pool (only-when-picked.guard.test.ts lists why it does not).
    writePool("default", "Default Pool", ["brave:placed"]);
    writePool("g1", "G1", ["brave:picked"]);
    const held = {
      version: 1,
      profiles: {
        "brave:placed": { type: "api_key", provider: "brave", key: DEFAULT_KEY, metadata: { displayName: "placed" } },
        "brave:picked": { type: "api_key", provider: "brave", key: G1_KEY, metadata: { displayName: "picked" } },
      },
      accountKindPlaces: { "brave:picked": { places: { "web-search": "not_routable" } } },
    } as unknown as AuthProfileStore;
    const ask = (use: { onPurpose?: true; automatic?: true }, poolId: string) =>
      providerAccessStatus(
        { provider: "brave", kind: "web-search", ...use, turnContext: { ...INSIDE, poolId } },
        deps(held),
      );
    for (const use of [{ onPurpose: true as const }, {}]) {
      const answer = ask(use, "g1");
      expect(answer).toMatchObject({ ok: false, reason: "only-when-picked" });
      expect((answer as { profileId?: string }).profileId).not.toBe("brave:placed");
      const message = (answer as { message?: string }).message ?? "";
      // Wording names only accounts in G1, never Default's placed account.
      expect(message).toContain("picked");
      expect(message).not.toContain("placed");
    }
    expect(ask({ automatic: true }, "g1")).toMatchObject({ ok: false, reason: "kept-out" });
    // Default's own chat still takes its placed account.
    expect(ask({ automatic: true }, "default")).toMatchObject({ ok: true, profileId: "brave:placed" });
  });

  it("only-when-picked wording in a G1 chat names G1's own placed account when one exists, never Default's", () => {
    writePool("default", "Default Pool", ["brave:default-placed"]);
    writePool("g1", "G1", ["brave:g1-placed", "brave:g1-picked"]);
    const held = {
      version: 1,
      profiles: {
        "brave:default-placed": {
          type: "api_key",
          provider: "brave",
          key: DEFAULT_KEY,
          metadata: { displayName: "default-placed" },
        },
        "brave:g1-placed": {
          type: "api_key",
          provider: "brave",
          key: G1_KEY,
          metadata: { displayName: "g1-placed" },
        },
        "brave:g1-picked": {
          type: "api_key",
          provider: "brave",
          key: G1_KEY,
          metadata: { displayName: "g1-picked" },
        },
      },
      arcUse: { "brave:g1-placed": { allowed: false, by: "operator", at: "2026-12-16T10:00:00.000Z" } },
      accountKindPlaces: { "brave:g1-picked": { places: { "web-search": "not_routable" } } },
    } as unknown as AuthProfileStore;
    const answer = providerAccessStatus(
      { provider: "brave", kind: "web-search", onPurpose: true, turnContext: { ...INSIDE, poolId: "g1" } },
      deps(held),
    );
    expect(answer).toMatchObject({ ok: false, reason: "only-when-picked" });
    const message = (answer as { message?: string }).message ?? "";
    expect(message).toContain("g1-placed");
    expect(message).toContain("g1-picked");
    expect(message).not.toContain("default-placed");
  });

  it("chat order only-when-picked refusal in a G1 chat never names Default's placed account", async () => {
    const { resolveAuthProfileOrderForUse } = await import("../auth-profiles/order.js");
    const { onlyWhenPickedMessage } = await import("../auth-profiles/routability.js");
    writePool("default", "Default Pool", ["xai:default-placed"]);
    writePool("g1", "G1", ["xai:g1-picked"]);
    const held = {
      version: 1,
      profiles: {
        "xai:default-placed": {
          type: "oauth",
          provider: "xai",
          access: DEFAULT_KEY,
          metadata: { displayName: "default-placed" },
        },
        "xai:g1-picked": {
          type: "api_key",
          provider: "xai",
          key: G1_KEY,
          metadata: { displayName: "g1-picked" },
        },
      },
      accountPlace: { "xai:default-placed": "routable", "xai:g1-picked": "not_routable" },
    } as unknown as AuthProfileStore;
    const order = resolveAuthProfileOrderForUse({
      store: held,
      provider: "xai",
      modelId: "grok-4",
      poolId: "g1",
      routableFor: "chat",
      turnContext: INSIDE,
    });
    expect(order.order).toEqual([]);
    expect(order.onlyWhenPicked).toBeDefined();
    const message = onlyWhenPickedMessage(held, order.onlyWhenPicked!, { ...INSIDE, poolId: "g1" });
    expect(message).toContain("g1-picked");
    expect(message).not.toContain("default-placed");
  });

  it("readPoolAccountSetForDisplay fails closed when routing.db becomes unreadable after pools were seen", () => {
    seedPools();
    expect(poolFenceSeen.isPoolFenceSeen()).toBe(true);
    expect(poolsStore.readPoolAccountSetForDisplay("g1")).toEqual(new Set(["brave:g1"]));
    expect(poolsStore.readPoolAccountSetForDisplay("default")).toEqual(new Set(["brave:default", "typesafe:default"]));

    // Point routing.db at an existing directory so SQLite cannot open it.
    const unreadableDir = mkdtempSync(path.join(dir, "unreadable-routing-db-"));
    setRoutingDbPathForTests(unreadableDir);

    // After pools were seen, unreadable routing.db fails closed to an empty set even on Default,
    // so refusal wording never names another pool's accounts.
    expect(poolsStore.readPoolAccountSetForDisplay("default")).toEqual(new Set());
    expect(poolsStore.readPoolAccountSetForDisplay(undefined)).toEqual(new Set());
    expect(poolsStore.readPoolAccountSetForDisplay("g1")).toEqual(new Set());
  });

  it("resolves the key of the pool's own account through the real key door, with the turn's pool and no other", async () => {
    seedPools();
    const held = store();
    const realDeps = providerAccessDepsForStore(held);
    const g1 = await resolveProviderAccess(
      { provider: "brave", kind: "web-search", turnContext: { ...INSIDE, poolId: "g1" } },
      { ...realDeps, providerRow: () => undefined },
    );
    expect(g1).toMatchObject({ ok: true, profileId: "brave:g1", apiKey: G1_KEY });
    const def = await resolveProviderAccess(
      { provider: "brave", kind: "web-search", turnContext: { ...INSIDE, poolId: "default" } },
      { ...realDeps, providerRow: () => undefined },
    );
    expect(def).toMatchObject({ ok: true, profileId: "brave:default", apiKey: DEFAULT_KEY });
  });
});
