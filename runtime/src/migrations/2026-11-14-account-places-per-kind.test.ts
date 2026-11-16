import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { accountKindForCredential } from "../agents/account-plan-predicate.js";
import { evaluateStoredCredentialEligibility } from "../agents/auth-profiles/credential-state.js";
import {
  profileIdsOfProvider,
  providerRoutability,
  readAccountPlace,
  servedKindsOfStoredProfile,
} from "../agents/auth-profiles/routability.js";
import { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore } from "../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { resolveKindOrder, type KindRow } from "../agents/routing/kind-resolver.js";
import {
  closeRoutingStore,
  readKindLists,
  readModelSwitches,
  readNotRoutableModelKeys,
  setModelSwitch,
  setRoutingDbPathForTests,
} from "../agents/routing/store.js";
import { resolveRowRoutability } from "../canon/model-routability.js";
import type { RoutingKind } from "../canon/routing-kinds.js";
import {
  createAccountPlacesMigration,
  listsAtUpgrade,
  placesAtUpgrade,
  type UpgradeAccount,
  type UpgradeFacts,
} from "./2026-11-14-account-places-per-kind.js";
import type { PlayerOneMigrationContext } from "./types.js";

// The upgrade stores what the build before answered, once, so no instance chooses differently (PDFs excepted).
// mai's shape: a ChatGPT sign-in, Google, OpenAI, OpenRouter and xAI keys, and the old picks.

const HOUR = 60 * 60 * 1000;

// The build before's rule for the two kinds that derived an account's verdict on every call, frozen here: the live
// copies went with the kind files that used them (routing experience, lane 3), as the upgrade keeps its own.
function keyKeptOutOfKind(facts: { paidPerUse: boolean; planServesKind: boolean; placedByOperator: boolean }) {
  return facts.paidPerUse && facts.planServesKind && !facts.placedByOperator
    ? ("placed_not_routable" as const)
    : undefined;
}
function servingKinds(store: AuthProfileStore, provider: string) {
  return profileIdsOfProvider(store, provider).flatMap((profileId) => {
    const stored = store.profiles[profileId]; // secret-scan-ok: a typed fixture value, not a literal secret
    return evaluateStoredCredentialEligibility({ credential: stored, now: Date.now() }).eligible
      ? [accountKindForCredential(stored.provider, stored)]
      : [];
  });
}
function providerHoldsOnlyApiKeys(params: { store: AuthProfileStore; provider: string }) {
  const kinds = servingKinds(params.store, params.provider);
  return kinds.length > 0 && kinds.every((kind) => kind === "api");
}
function providerHasPlanAccount(params: { store: AuthProfileStore; provider: string }) {
  return servingKinds(params.store, params.provider).some((kind) => kind === "subscription" || kind === "included");
}
const CODEX = "openai-codex:me";
const KEYS = ["google:key", "openai:key", "openrouter:key", "xai:key"];
const log = { info: () => {}, warn: () => {} };

function sampleStore(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [CODEX]: { type: "oauth", provider: "openai-codex", access: "a", refresh: "r", expires: Date.now() + HOUR },
      "google:key": { type: "api_key", provider: "google", key: "g" }, // secret-scan-ok
      "openai:key": { type: "api_key", provider: "openai", key: "o" }, // secret-scan-ok
      "openrouter:key": { type: "api_key", provider: "openrouter", key: "r" }, // secret-scan-ok
      "xai:key": { type: "api_key", provider: "xai", key: "x" }, // secret-scan-ok
    },
    // Placed once at the phase 1 upgrade: every key beside the sign-in out of chat, xAI's named in a written chain.
    accountPlace: {
      "google:key": "not_routable",
      "openai:key": "not_routable",
      "openrouter:key": "not_routable",
      "xai:key": "routable",
    },
  };
}

/** What the build before answered about the world on mai: the sign-in serves, every key's provider holds only keys. */
const maiFacts: UpgradeFacts = {
  holdsOnlyApiKeys: (provider) => provider !== "openai-codex",
  imageGenerationPlanServes: true,
  imageDescriptionPlanServes: true,
};

/** The old picks: xAI's image model placed up for making images, a Google row placed up and a model blocked for describing. */
const OLD_LISTS: Array<[string, string, "routable" | "not_routable", number]> = [
  ["image-generation", "xai/grok-imagine-image-2.0", "routable", 0],
  ["image-generation", "openai/gpt-image-1", "not_routable", 1],
  ["image-description", "google/gemini-3-flash", "routable", 0],
  ["judgement", "google/gemini-3-flash", "routable", 0],
  ["transcription", "openai/gpt-4o-transcribe", "not_routable", 0],
];

describe("the upgrade to a place for each kind, on mai's shape", () => {
  let dir: string;
  let agentDir: string;
  let routingFile: string;
  let previousSingleStore: string | undefined;

  beforeEach(() => {
    previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "account-places-upgrade-"));
    agentDir = path.join(dir, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    routingFile = path.join(dir, "routing.db");
    setRoutingDbPathForTests(routingFile);
    readKindLists("judgement"); // opens the store, which creates the tables
  });

  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    if (previousSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousSingleStore;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function arrange(store: AuthProfileStore, options: { oldLists?: boolean; chatBlocked?: string[] } = {}) {
    fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify(store), "utf8");
    const db = new DatabaseSync(routingFile);
    try {
      for (const [kind, key, place, position] of options.oldLists === false ? [] : OLD_LISTS) {
        db.prepare("INSERT INTO routing_kind_rows (kind, row_key, place, position) VALUES (?, ?, ?, ?)").run(
          kind,
          key,
          place,
          position,
        );
      }
      for (const key of options.chatBlocked ?? ["anthropic/opus-5"]) {
        db.prepare("INSERT INTO routing_not_routable_models (model_key, created_at) VALUES (?, ?)").run(key, 1);
      }
    } finally {
      db.close();
    }
  }

  const upgrade = createAccountPlacesMigration({ agentDir: async () => agentDir, facts: async () => maiFacts });
  const boot = async () => {
    const prepared = await upgrade.prepare?.({ log });
    const context = { db: undefined as never, log, prepared } satisfies PlayerOneMigrationContext;
    upgrade.run(context);
    return { prepared, verified: upgrade.verify(context) };
  };

  it("places each key for each kind with the build before's answers, and no sign-in out of anything", async () => {
    arrange(sampleStore());
    const { verified } = await boot();
    expect(verified).toBe(true);
    clearRuntimeAuthProfileStoreSnapshots();
    const store = ensureAuthProfileStore(agentDir);
    for (const key of KEYS) {
      expect(readAccountPlace(store, key, "image-generation"), key).toBe("not_routable");
      expect(readAccountPlace(store, key, "image-description"), key).toBe("not_routable");
      // Reading PDFs takes describing images' place: the one use that chooses differently afterwards.
      expect(readAccountPlace(store, key, "pdf-reading"), key).toBe("not_routable");
    }
    // Every other kind is automatic, as before: stored, so the answer is held.
    for (const kind of ["transcription", "spoken-replies", "embedding"] as RoutingKind[]) {
      expect(readAccountPlace(store, "openai:key", kind), kind).toBe("routable");
    }
    for (const kind of ["image-generation", "image-description", "pdf-reading"] as RoutingKind[]) {
      expect(readAccountPlace(store, CODEX, kind), `sign-in ${kind}`).toBeUndefined();
    }
    expect(store.accountKindPlaces?.[CODEX]).toEqual({ places: {} });
  });

  it("leaves chat's place where it was, for the previous image to read after a rollback", async () => {
    arrange(sampleStore());
    await boot();
    clearRuntimeAuthProfileStoreSnapshots();
    expect(ensureAuthProfileStore(agentDir).accountPlace).toEqual(sampleStore().accountPlace);
    // The tables the lists came from are left as they were.
    const db = new DatabaseSync(routingFile);
    try {
      expect(db.prepare("SELECT COUNT(*) AS n FROM routing_kind_rows").get()).toEqual({ n: OLD_LISTS.length });
      expect(db.prepare("SELECT COUNT(*) AS n FROM routing_not_routable_models").get()).toEqual({ n: 1 });
    } finally {
      db.close();
    }
  });

  it("carries the order, the blocked models and the allowed ones, and a placed row on a kept-out key stays automatic", async () => {
    arrange(sampleStore());
    await boot();
    expect(readKindLists("image-generation")).toEqual({
      routable: ["xai/grok-imagine-image-2.0"],
      notRoutable: ["openai/gpt-image-1"],
      allowed: ["xai/grok-imagine-image-2.0"],
    });
    // Google's key is kept out of describing images, so the row placed up on it stays automatic as an allowed model.
    expect(readModelSwitches("image-description").allowed).toEqual(["google/gemini-3-flash"]);
    // A kind no plan covers carries the order alone: nothing there was kept out.
    expect(readKindLists("judgement")).toEqual({ routable: ["google/gemini-3-flash"], notRoutable: [] });
    expect(readKindLists("transcription")).toEqual({ routable: [], notRoutable: ["openai/gpt-4o-transcribe"] });
    expect([...readNotRoutableModelKeys()]).toEqual(["anthropic/opus-5"]);
  });

  it("is safe to run twice, and never over what the operator changed since", async () => {
    arrange(sampleStore());
    await boot();
    // The operator lifts the key's place for making images and takes the model's block away.
    const { setAccountPlace } = await import("../agents/auth-profiles/account-place.js");
    await setAccountPlace({ profileId: "openai:key", kind: "image-generation", place: "routable", agentDir });
    setModelSwitch("image-generation", "openai/gpt-image-1", null);
    const again = await boot();
    expect(again.prepared).toMatchObject({ accounts: 0 });
    clearRuntimeAuthProfileStoreSnapshots();
    expect(readAccountPlace(ensureAuthProfileStore(agentDir), "openai:key", "image-generation")).toBe("routable");
    expect(readKindLists("image-generation").notRoutable).toEqual(["openai/gpt-image-1"]);
  });

  it("finds nothing to convert on a fresh instance, and marks it done", async () => {
    arrange({ version: 1, profiles: {} }, { oldLists: false, chatBlocked: [] });
    const { verified, prepared } = await boot();
    expect(verified).toBe(true);
    expect(prepared).toMatchObject({ accounts: 0, order: 0, switches: 0, left: 0 });
  });

  it("throws from run when prepare did not answer, so the boot defers it", () => {
    expect(() => upgrade.run({ db: undefined as never, log })).toThrow(/not converted/);
    expect(upgrade.verify({ db: undefined as never, log })).toBe(false);
  });

  // THE PROOF: the same rows asked the build before's way and the stored way answer the same.
  describe("resolves the same rows as the build before did, for each kind", () => {
    const rowsOf = (kind: string, keys: string[]): KindRow[] =>
      keys.map((key) => ({
        key,
        provider: key.slice(0, key.indexOf("/")),
        tier: key.startsWith("openai-codex/") ? 0 : 1,
      }));

    function oldVerdict(
      store: AuthProfileStore,
      kind: "image-generation" | "image-description",
      row: KindRow,
      placedUp: Set<string>,
    ) {
      if (kind === "image-generation") {
        // The sign-in adapter is the plan; every other row runs on a key while it can be called.
        const paidPerUse = row.provider !== "openai-codex";
        return keyKeptOutOfKind({ paidPerUse, planServesKind: true, placedByOperator: placedUp.has(row.key) });
      }
      const placedByOperator = placedUp.has(row.key);
      const kept = keyKeptOutOfKind({
        paidPerUse: providerHoldsOnlyApiKeys({ store, provider: row.provider }),
        planServesKind: providerHasPlanAccount({ store, provider: "openai-codex" }),
        placedByOperator,
      });
      if (kept || placedByOperator) {
        return kept;
      }
      const answer = providerRoutability({ store, provider: row.provider, kind: "chat" });
      return answer.routable ? undefined : answer.reason;
    }

    it.each([
      [
        "image-generation" as const,
        [
          "openai-codex/gpt-image-2",
          "xai/grok-imagine-image-2.0",
          "google/imagen-4",
          "openai/gpt-image-1",
          "openrouter/google/gemini-3.1-flash-image",
        ],
      ],
      [
        "image-description" as const,
        ["openai-codex/gpt-6", "google/gemini-3-flash", "openai/gpt-6", "openrouter/google/gemini-3", "xai/grok-5"],
      ],
    ])("%s: the same candidates, in the same order, with the same rows kept out", async (kind, keys) => {
      arrange(sampleStore());
      await boot();
      clearRuntimeAuthProfileStoreSnapshots();
      const store = ensureAuthProfileStore(agentDir);
      const rows = rowsOf(kind, keys);
      const stored = readKindLists(kind);
      const placedUp = new Set(
        OLD_LISTS.filter(([k, , place]) => k === kind && place === "routable").map(([, key]) => key),
      );
      const oldOrder = resolveKindOrder({
        kind,
        rows,
        stored: { routable: [...placedUp], notRoutable: stored.notRoutable },
        facts: { providerOrder: [], accountReason: (row) => oldVerdict(store, kind, row, placedUp) },
      });
      const newOrder = resolveKindOrder({
        kind,
        rows,
        stored,
        facts: {
          providerOrder: [],
          accountReason: (row) => {
            const answer = providerRoutability({ store, provider: row.provider, kind });
            return answer.routable ? undefined : answer.reason;
          },
          // The upgrade's own reading, as it resolved then. Since 2026-11-16 an allowed row whose kept-out key bills
          // waits for the operator's OK on top of it (canon `needsOk`, image-kind.test.ts's mai shape pins it).
          accountCanBill: () => false,
        },
      });
      expect(newOrder.candidates.map((row) => row.key)).toEqual(oldOrder.candidates.map((row) => row.key));
      expect(newOrder.notRoutable.map((state) => state.row.key).toSorted()).toEqual(
        oldOrder.notRoutable.map((state) => state.row.key).toSorted(),
      );
      expect(newOrder.candidates[0]?.key).toBeDefined();
    });

    it.each([
      "judgement",
      "web-search",
      "video-description",
      "transcription",
      "spoken-replies",
      "embedding",
      "live-voice",
    ] as RoutingKind[])("%s: every connected account is automatic, as before", async (kind) => {
      arrange(sampleStore());
      await boot();
      clearRuntimeAuthProfileStoreSnapshots();
      const store = ensureAuthProfileStore(agentDir);
      for (const provider of ["google", "openai", "openrouter", "xai"]) {
        expect(providerRoutability({ store, provider, kind }), `${provider} ${kind}`).toEqual({ routable: true });
      }
    });

    it("reading PDFs is the one kind that differs: a key kept out of describing images is kept out of PDFs", async () => {
      arrange(sampleStore());
      await boot();
      clearRuntimeAuthProfileStoreSnapshots();
      const store = ensureAuthProfileStore(agentDir);
      expect(providerRoutability({ store, provider: "openai", kind: "pdf-reading" })).toMatchObject({
        routable: false,
      });
      expect(providerRoutability({ store, provider: "openai-codex", kind: "pdf-reading" })).toEqual({ routable: true });
      expect(
        resolveRowRoutability({ kind: "pdf-reading", modelKey: "openai/gpt-6", accountReason: "placed_not_routable" })
          .routable,
      ).toBe(false);
    });
  });
});

describe("the derivation, apart from the stores", () => {
  const account = (overrides: Partial<UpgradeAccount>): UpgradeAccount => ({
    profileId: "p:one",
    provider: "p",
    accountKind: "api",
    isKey: true,
    servedKinds: ["chat", "image-generation", "image-description", "pdf-reading", "spoken-replies"],
    chatPlace: undefined,
    ...overrides,
  });

  it("keeps a key out of making images only while a sign-in adapter can serve it", () => {
    const keyed = account({});
    expect(
      placesAtUpgrade([keyed], { ...maiFacts, imageGenerationPlanServes: true }).get("p:one")?.["image-generation"],
    ).toBe("not_routable");
    expect(
      placesAtUpgrade([keyed], { ...maiFacts, imageGenerationPlanServes: false }).get("p:one")?.["image-generation"],
    ).toBe("routable");
  });

  it("takes an account placed out for chat out of describing images and PDFs, a sign-in included", () => {
    const signIn = account({ accountKind: "subscription", isKey: false, chatPlace: "not_routable" });
    expect(placesAtUpgrade([signIn], { ...maiFacts, imageDescriptionPlanServes: false }).get("p:one")).toEqual({
      "image-description": "not_routable",
      "pdf-reading": "not_routable",
    });
  });

  it("does not keep a key out where its provider has a sign-in too: its own place for chat decides", () => {
    const beside = account({ chatPlace: "routable" });
    const facts = { ...maiFacts, holdsOnlyApiKeys: () => false };
    expect(placesAtUpgrade([beside], facts).get("p:one")?.["image-description"]).toBe("routable");
  });

  it("counts only the accounts that serve the kind: a sign-in that cannot make images beside a placed key keeps the row in use", () => {
    // xAI on mai: the SuperGrok sign-in does not make images, so it has no place for the kind; the key is kept out.
    const accounts = [
      account({
        profileId: "xai:default",
        provider: "xai",
        accountKind: "subscription",
        isKey: false,
        servedKinds: ["chat"],
      }),
      account({ profileId: "xai:api-key", provider: "xai", servedKinds: ["chat", "image-generation"] }),
    ];
    const places = placesAtUpgrade(accounts, maiFacts);
    expect(places.get("xai:default")).toEqual({});
    expect(places.get("xai:api-key")?.["image-generation"]).toBe("not_routable");
    const legacy = {
      kinds: { "image-generation": { routable: ["xai/grok-imagine-image-2.0"], notRoutable: [] } },
      chatBlocked: [],
    };
    const lists = listsAtUpgrade({ legacy, accounts, places });
    expect(lists.order["image-generation"]).toEqual(["xai/grok-imagine-image-2.0"]);
    expect(lists.switches).toEqual([
      { kind: "image-generation", rowKey: "xai/grok-imagine-image-2.0", modelSwitch: "always" },
    ]);
    // The same row for describing images, where the sign-in does serve the kind and is not kept out: no switch is needed.
    const described = listsAtUpgrade({
      legacy: { kinds: { "image-description": { routable: ["xai/grok-5"], notRoutable: [] } }, chatBlocked: [] },
      accounts: [
        account({
          profileId: "xai:default",
          provider: "xai",
          accountKind: "subscription",
          isKey: false,
          servedKinds: ["chat", "image-description"],
        }),
        account({ profileId: "xai:api-key", provider: "xai", servedKinds: ["chat", "image-description"] }),
      ],
      places: new Map([
        ["xai:default", {}],
        ["xai:api-key", { "image-description": "not_routable" as const }],
      ]),
    });
    expect(described.switches).toEqual([]);
  });

  it("keeps an ElevenLabs key where it is: it serves live calls, so it gets a Live calls place, on", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: { "elevenlabs:default": { type: "api_key", provider: "elevenlabs", key: "e" } }, // secret-scan-ok
    };
    const places = placesAtUpgrade(
      [
        account({
          profileId: "elevenlabs:default",
          provider: "elevenlabs",
          servedKinds: servedKindsOfStoredProfile(store, "elevenlabs:default"),
        }),
      ],
      maiFacts,
    );
    expect(places.get("elevenlabs:default")?.["live-voice"]).toBe("routable");
    expect(places.get("elevenlabs:default")?.["spoken-replies"]).toBe("routable");
  });

  it("makes a placed row an allowed model only where no account of its provider is routable for the kind", () => {
    const accounts = [account({ profileId: "p:a" }), account({ profileId: "p:b" })];
    const places = new Map([
      ["p:a", { "image-description": "not_routable" as const }],
      ["p:b", { "image-description": "routable" as const }],
    ]);
    const lists = listsAtUpgrade({
      legacy: { kinds: { "image-description": { routable: ["p/model"], notRoutable: [] } }, chatBlocked: [] },
      accounts,
      places,
    });
    expect(lists.switches).toEqual([]);
    places.set("p:b", { "image-description": "not_routable" });
    expect(
      listsAtUpgrade({
        legacy: { kinds: { "image-description": { routable: ["p/model"], notRoutable: [] } }, chatBlocked: [] },
        accounts,
        places,
      }).switches,
    ).toEqual([{ kind: "image-description", rowKey: "p/model", modelSwitch: "always" }]);
  });
});

// The kind of each account the migration reads is the catalogue's, so a sign-in is a subscription and a key a key.
describe("the accounts the migration reads", () => {
  it("is a ChatGPT sign-in as a subscription and an OpenAI key as an API key", () => {
    const store = sampleStore();
    expect(accountKindForCredential("openai-codex", store.profiles[CODEX])).toBe("subscription");
    expect(accountKindForCredential("openai", store.profiles["openai:key"])).toBe("api");
  });
});
