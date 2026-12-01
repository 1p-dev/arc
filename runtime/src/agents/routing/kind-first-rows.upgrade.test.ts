/**
 * Each kind's first row is what it was, for every mix of accounts (routing
 * experience, lane 3). The kinds used to derive an account's verdict on every
 * call (making and describing images); they now read the place the upgrade
 * stored for each kind (`migrations/2026-11-14-account-places-per-kind.ts`).
 * This holds the first row the build before chose for each mix, run against a
 * store the upgrade converted, so moving a kind onto the stored place changes
 * no answer. It ran green on the build before the change.
 *
 * Reading PDFs is not here: it is the one kind the upgrade changes on purpose.
 * Describing images also changed on purpose for `openai-codex` mixes without
 * `anthropic` once `openai-codex` gained its bundled image-description adapter
 * (T-1201).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { imageGenerationKindOrder } from "../../image-generation/image-kind.js";
import { type MediaListKind, mediaKindOrder } from "../../media-understanding/media-kind.js";
import { buildMediaUnderstandingRegistry } from "../../media-understanding/provider-registry.js";
import {
  listsAtUpgrade,
  placesAtUpgrade,
  type UpgradeAccount,
} from "../../migrations/2026-11-14-account-places-per-kind.js";
import { createEmptyPluginRegistry } from "../../plugins/registry.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import type { SpeechProviderPlugin } from "../../plugins/types.js";
import { speechKindOrder } from "../../tts/speech-kind.js";
import { resolveTtsConfig } from "../../tts/tts.js";
import { accountKindForCredential } from "../account-plan-predicate.js";
import { servedKindsOfStoredProfile } from "../auth-profiles/routability.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import type { KindOrder, KindStoredLists } from "./kind-resolver.js";
import type { KindSources } from "./kind-sources.js";

const HOUR = 60 * 60 * 1000;

/** The accounts a mix is made of: two plans and five keys, one account for each provider. */
const ATOMS = [
  { id: "openai-codex:me", provider: "openai-codex", signIn: true },
  { id: "anthropic:max", provider: "anthropic", signIn: true },
  { id: "openai:key", provider: "openai", signIn: false },
  { id: "google:key", provider: "google", signIn: false },
  { id: "xai:key", provider: "xai", signIn: false },
  { id: "groq:key", provider: "groq", signIn: false },
  { id: "fal:key", provider: "fal", signIn: false },
] as const;

type Mix = {
  /** The atoms' ids, joined, plus `openai-out` when the operator kept the OpenAI key out of chat. */
  name: string;
  atoms: ReadonlyArray<(typeof ATOMS)[number]>;
  openaiOutOfChat: boolean;
};

/** Every subset of the atoms, and, where the OpenAI key is in and no plan placed it out, the same with it kept out of chat. */
function mixes(): Mix[] {
  const result: Mix[] = [];
  for (let bits = 0; bits < 1 << ATOMS.length; bits++) {
    const atoms = ATOMS.filter((_, index) => (bits & (1 << index)) !== 0);
    const name = atoms.map((atom) => atom.provider).join("+") || "none";
    result.push({ name, atoms, openaiOutOfChat: false });
    const plan = atoms.some((atom) => atom.signIn);
    if (!plan && atoms.some((atom) => atom.provider === "openai")) {
      result.push({ name: `${name}+openai-out`, atoms, openaiOutOfChat: true });
    }
  }
  return result;
}

/** The mix's credential store, with chat's places as phase 1 stored them: a key beside a plan, or one the operator moved, is out. */
function storeOf(mix: Mix): AuthProfileStore {
  const plan = mix.atoms.some((atom) => atom.signIn);
  const profiles: AuthProfileStore["profiles"] = {};
  const accountPlace: Record<string, "routable" | "not_routable"> = {};
  for (const atom of mix.atoms) {
    profiles[atom.id] = atom.signIn
      ? { type: "oauth", provider: atom.provider, access: "a", refresh: "r", expires: Date.now() + HOUR } // secret-scan-ok: inert fixture
      : { type: "api_key", provider: atom.provider, key: `${atom.provider}-fixture` }; // secret-scan-ok: inert fixture
    if (!atom.signIn) {
      accountPlace[atom.id] = plan || (mix.openaiOutOfChat && atom.provider === "openai") ? "not_routable" : "routable";
    }
  }
  return { version: 1, profiles, accountPlace } as AuthProfileStore;
}

/** The same store after the upgrade stored each account's place for each kind, from what the build before answered. */
function upgraded(mix: Mix): AuthProfileStore {
  const store = storeOf(mix);
  const has = (provider: string) => mix.atoms.some((atom) => atom.provider === provider);
  const accounts: UpgradeAccount[] = Object.entries(store.profiles).map(([profileId, credential]) => ({
    profileId,
    provider: credential.provider,
    accountKind: accountKindForCredential(credential.provider, credential),
    isKey: credential.type === "api_key",
    servedKinds: servedKindsOfStoredProfile(store, profileId),
    chatPlace: store.accountPlace?.[profileId],
  }));
  const places = placesAtUpgrade(accounts, {
    // One account for each provider: a provider holds only keys when its one account is a key.
    holdsOnlyApiKeys: (provider) => mix.atoms.some((atom) => atom.provider === provider && !atom.signIn),
    imageGenerationPlanServes: has("openai-codex"),
    imageDescriptionPlanServes: has("anthropic"),
  });
  store.accountKindPlaces = Object.fromEntries(
    [...places].map(([profileId, kindPlaces]) => [profileId, { places: kindPlaces }]),
  );
  return store;
}

const NONE: KindStoredLists = { routable: [], notRoutable: [] };
const sources: KindSources = {
  stored: () => NONE,
  providerOrder: () => [],
  ignored: () => new Set(),
};

const speaker = (id: string, connection?: string): SpeechProviderPlugin =>
  ({
    id,
    label: id,
    synthesize: async () => ({}),
    ...(connection ? { connection } : {}),
  }) as unknown as SpeechProviderPlugin;
const SPEAKERS = [
  speaker("openai", "openai"),
  // A speech row on xAI's account that starts above the line, as this test's speakers always did. xAI's own speech
  // provider (2026-11-16) starts below it (`OFFERED_ONLY_SPEECH_PROVIDERS`), which is the Speech list's rule, not the
  // upgrade's: this test holds what the upgrade's places change, so its row keeps another key.
  speaker("xai-voice", "xai"),
  speaker("google", "google"),
  speaker("microsoft"),
];

/** The provider of the first row: the account that bills is the answer, and a catalogue update may rename the model. */
const first = (order: KindOrder) => order.candidates[0]?.provider ?? "-";

/** The first row of each kind for the mix, joined: making images, describing images, describing video, transcription, speech. */
function firstRows(mix: Mix, store: AuthProfileStore): string {
  const account = (provider: string) => mix.atoms.find((atom) => atom.provider === provider);
  const key = (provider: string) => account(provider)?.signIn === false;
  const media = (kind: MediaListKind) =>
    first(
      mediaKindOrder(kind, {
        cfg: {},
        agentDir: "/tmp/agent",
        registry: buildMediaUnderstandingRegistry(),
        managedProviders: () => [],
        authStore: store,
        sources,
        // Describing images runs on chat's dispatch, where a sign-in serves; the others need a key.
        blockOf: (provider) =>
          kind === "image-description"
            ? account(provider)
              ? undefined
              : "not-connected"
            : key(provider)
              ? undefined
              : account(provider)
                ? "needs-api-key"
                : "not-connected",
      }),
    );
  const cfg = {};
  const speech = speechKindOrder({
    cfg,
    config: resolveTtsConfig(cfg),
    providers: SPEAKERS,
    sources,
    authStore: store,
    blockOf: (provider) => (provider.connection && !key(provider.connection) ? "not-connected" : undefined),
  });
  return [
    first(
      imageGenerationKindOrder({
        cfg: {},
        agentDir: "/tmp/agent",
        authStore: store,
        sources,
        accessOf: (adapter) =>
          adapter.auth === "none" || account(adapter.id) ? { ok: true } : { ok: false, reason: "not-connected" },
      }),
    ),
    media("image-description"),
    media("video-description"),
    media("transcription"),
    first(speech),
  ].join(" | ");
}

describe("each kind's first row, for every mix of accounts, on the places the upgrade stored", () => {
  beforeEach(() => {
    setActivePluginRegistry(createEmptyPluginRegistry());
  });
  afterEach(() => {
    setActivePluginRegistry(createEmptyPluginRegistry());
  });

  it("is the row the build before chose", () => {
    const table = Object.fromEntries(mixes().map((mix) => [mix.name, firstRows(mix, upgraded(mix))]));
    expect(table).toEqual(FIRST_ROWS);
  });
});

describe("a placed first row, on mai's xAI: a sign-in that cannot make images beside the key the operator placed first", () => {
  beforeEach(() => {
    setActivePluginRegistry(createEmptyPluginRegistry());
  });
  afterEach(() => {
    setActivePluginRegistry(createEmptyPluginRegistry());
  });

  // Frank, 2026-11-16: the upgrade carried the placed row as an allowed model while the key was kept out of making
  // images, and allowing a model is not the yes for an account that bills. It waits for the operator's OK, the
  // sign-in's row serves meanwhile, and it is first again once the key is allowed for making images.
  it("waits for the operator's OK after the upgrade, and is first again once the key is allowed for making images", () => {
    const PLACED = "xai/grok-imagine-image-2.0";
    const store = {
      version: 1,
      profiles: {
        "openai-codex:default": {
          type: "oauth",
          provider: "openai-codex",
          access: "a",
          refresh: "r",
          expires: Date.now() + HOUR,
        }, // secret-scan-ok: inert fixture
        "xai:default": { type: "oauth", provider: "xai", access: "a", refresh: "r", expires: Date.now() + HOUR }, // secret-scan-ok: inert fixture
        "xai:api-key": { type: "api_key", provider: "xai", key: "xai-fixture" }, // secret-scan-ok: inert fixture
      },
      accountPlace: { "xai:api-key": "routable" },
    } as AuthProfileStore;
    const accounts: UpgradeAccount[] = Object.entries(store.profiles).map(([profileId, credential]) => ({
      profileId,
      provider: credential.provider,
      accountKind: accountKindForCredential(credential.provider, credential),
      isKey: credential.type === "api_key",
      servedKinds: servedKindsOfStoredProfile(store, profileId),
      chatPlace: store.accountPlace?.[profileId],
    }));
    const places = placesAtUpgrade(accounts, {
      holdsOnlyApiKeys: () => false,
      imageGenerationPlanServes: true,
      imageDescriptionPlanServes: true,
    });
    store.accountKindPlaces = Object.fromEntries(
      [...places].map(([profileId, kindPlaces]) => [profileId, { places: kindPlaces }]),
    );
    const lists = listsAtUpgrade({
      legacy: { kinds: { "image-generation": { routable: [PLACED], notRoutable: [] } }, chatBlocked: [] },
      accounts,
      places,
    });
    const stored: KindStoredLists = {
      routable: lists.order["image-generation"] ?? [],
      notRoutable: [],
      allowed: lists.switches.filter((entry) => entry.modelSwitch === "always").map((entry) => entry.rowKey),
    };
    const orderOn = (accountStore: AuthProfileStore) =>
      imageGenerationKindOrder({
        cfg: {},
        agentDir: "/tmp/agent",
        authStore: accountStore,
        sources: { ...sources, stored: () => stored },
        accessOf: () => ({ ok: true }),
      });
    const held = orderOn(store);
    expect(held.candidates.map((row) => row.key)).not.toContain(PLACED);
    expect(held.notRoutable.find((state) => state.row.key === PLACED)).toMatchObject({
      switch: "always",
      needsOk: true,
      needsOkAccount: "xai:api-key",
    });
    const allowed = orderOn({
      ...store,
      accountKindPlaces: {
        ...store.accountKindPlaces,
        "xai:api-key": {
          places: { ...store.accountKindPlaces?.["xai:api-key"]?.places, "image-generation": "routable" },
        },
      },
    } as AuthProfileStore);
    expect(allowed.candidates[0]?.key).toBe(PLACED);
    expect(allowed.routable[0]?.decidedBy).toBe("allowed");
    expect(allowed.notRoutable.map((state) => state.row.key)).not.toContain(PLACED);
  });
});

/** The provider of the first row of making images | describing images | describing video | transcription | speech, as the build before chose it (printed from `988f6ab1ed`; `openai-codex` mixes without `anthropic` updated in T-1201 when `openai-codex` gained its bundled image-description adapter). */
const FIRST_ROWS: Record<string, string> = {
  none: "- | - | - | - | microsoft",
  "openai-codex": "openai-codex | openai-codex | - | - | microsoft",
  anthropic: "- | anthropic | - | - | microsoft",
  "openai-codex+anthropic": "openai-codex | anthropic | - | - | microsoft",
  openai: "openai | openai | - | openai | openai",
  "openai+openai-out": "openai | - | - | openai | openai",
  "openai-codex+openai": "openai-codex | openai-codex | - | openai | openai",
  "anthropic+openai": "openai | anthropic | - | openai | openai",
  "openai-codex+anthropic+openai": "openai-codex | anthropic | - | openai | openai",
  google: "google | google | google | - | google",
  "openai-codex+google": "openai-codex | openai-codex | google | - | google",
  "anthropic+google": "google | anthropic | google | - | google",
  "openai-codex+anthropic+google": "openai-codex | anthropic | google | - | google",
  "openai+google": "openai | openai | google | openai | openai",
  "openai+google+openai-out": "openai | google | google | openai | openai",
  "openai-codex+openai+google": "openai-codex | openai-codex | google | openai | openai",
  "anthropic+openai+google": "openai | anthropic | google | openai | openai",
  "openai-codex+anthropic+openai+google": "openai-codex | anthropic | google | openai | openai",
  xai: "xai | - | - | xai | xai",
  "openai-codex+xai": "openai-codex | openai-codex | - | xai | xai",
  "anthropic+xai": "xai | anthropic | - | xai | xai",
  "openai-codex+anthropic+xai": "openai-codex | anthropic | - | xai | xai",
  "openai+xai": "openai | openai | - | openai | openai",
  "openai+xai+openai-out": "openai | - | - | openai | openai",
  "openai-codex+openai+xai": "openai-codex | openai-codex | - | openai | openai",
  "anthropic+openai+xai": "openai | anthropic | - | openai | openai",
  "openai-codex+anthropic+openai+xai": "openai-codex | anthropic | - | openai | openai",
  "google+xai": "xai | google | google | xai | xai",
  "openai-codex+google+xai": "openai-codex | openai-codex | google | xai | xai",
  "anthropic+google+xai": "xai | anthropic | google | xai | xai",
  "openai-codex+anthropic+google+xai": "openai-codex | anthropic | google | xai | xai",
  "openai+google+xai": "openai | openai | google | openai | openai",
  "openai+google+xai+openai-out": "openai | google | google | openai | openai",
  "openai-codex+openai+google+xai": "openai-codex | openai-codex | google | openai | openai",
  "anthropic+openai+google+xai": "openai | anthropic | google | openai | openai",
  "openai-codex+anthropic+openai+google+xai": "openai-codex | anthropic | google | openai | openai",
  groq: "- | - | - | groq | microsoft",
  "openai-codex+groq": "openai-codex | openai-codex | - | groq | microsoft",
  "anthropic+groq": "- | anthropic | - | groq | microsoft",
  "openai-codex+anthropic+groq": "openai-codex | anthropic | - | groq | microsoft",
  "openai+groq": "openai | openai | - | openai | openai",
  "openai+groq+openai-out": "openai | - | - | openai | openai",
  "openai-codex+openai+groq": "openai-codex | openai-codex | - | openai | openai",
  "anthropic+openai+groq": "openai | anthropic | - | openai | openai",
  "openai-codex+anthropic+openai+groq": "openai-codex | anthropic | - | openai | openai",
  "google+groq": "google | google | google | groq | google",
  "openai-codex+google+groq": "openai-codex | openai-codex | google | groq | google",
  "anthropic+google+groq": "google | anthropic | google | groq | google",
  "openai-codex+anthropic+google+groq": "openai-codex | anthropic | google | groq | google",
  "openai+google+groq": "openai | openai | google | openai | openai",
  "openai+google+groq+openai-out": "openai | google | google | openai | openai",
  "openai-codex+openai+google+groq": "openai-codex | openai-codex | google | openai | openai",
  "anthropic+openai+google+groq": "openai | anthropic | google | openai | openai",
  "openai-codex+anthropic+openai+google+groq": "openai-codex | anthropic | google | openai | openai",
  "xai+groq": "xai | - | - | xai | xai",
  "openai-codex+xai+groq": "openai-codex | openai-codex | - | xai | xai",
  "anthropic+xai+groq": "xai | anthropic | - | xai | xai",
  "openai-codex+anthropic+xai+groq": "openai-codex | anthropic | - | xai | xai",
  "openai+xai+groq": "openai | openai | - | openai | openai",
  "openai+xai+groq+openai-out": "openai | - | - | openai | openai",
  "openai-codex+openai+xai+groq": "openai-codex | openai-codex | - | openai | openai",
  "anthropic+openai+xai+groq": "openai | anthropic | - | openai | openai",
  "openai-codex+anthropic+openai+xai+groq": "openai-codex | anthropic | - | openai | openai",
  "google+xai+groq": "xai | google | google | xai | xai",
  "openai-codex+google+xai+groq": "openai-codex | openai-codex | google | xai | xai",
  "anthropic+google+xai+groq": "xai | anthropic | google | xai | xai",
  "openai-codex+anthropic+google+xai+groq": "openai-codex | anthropic | google | xai | xai",
  "openai+google+xai+groq": "openai | openai | google | openai | openai",
  "openai+google+xai+groq+openai-out": "openai | google | google | openai | openai",
  "openai-codex+openai+google+xai+groq": "openai-codex | openai-codex | google | openai | openai",
  "anthropic+openai+google+xai+groq": "openai | anthropic | google | openai | openai",
  "openai-codex+anthropic+openai+google+xai+groq": "openai-codex | anthropic | google | openai | openai",
  fal: "fal | - | - | - | microsoft",
  "openai-codex+fal": "openai-codex | openai-codex | - | - | microsoft",
  "anthropic+fal": "fal | anthropic | - | - | microsoft",
  "openai-codex+anthropic+fal": "openai-codex | anthropic | - | - | microsoft",
  "openai+fal": "openai | openai | - | openai | openai",
  "openai+fal+openai-out": "openai | - | - | openai | openai",
  "openai-codex+openai+fal": "openai-codex | openai-codex | - | openai | openai",
  "anthropic+openai+fal": "openai | anthropic | - | openai | openai",
  "openai-codex+anthropic+openai+fal": "openai-codex | anthropic | - | openai | openai",
  "google+fal": "google | google | google | - | google",
  "openai-codex+google+fal": "openai-codex | openai-codex | google | - | google",
  "anthropic+google+fal": "google | anthropic | google | - | google",
  "openai-codex+anthropic+google+fal": "openai-codex | anthropic | google | - | google",
  "openai+google+fal": "openai | openai | google | openai | openai",
  "openai+google+fal+openai-out": "openai | google | google | openai | openai",
  "openai-codex+openai+google+fal": "openai-codex | openai-codex | google | openai | openai",
  "anthropic+openai+google+fal": "openai | anthropic | google | openai | openai",
  "openai-codex+anthropic+openai+google+fal": "openai-codex | anthropic | google | openai | openai",
  "xai+fal": "xai | - | - | xai | xai",
  "openai-codex+xai+fal": "openai-codex | openai-codex | - | xai | xai",
  "anthropic+xai+fal": "xai | anthropic | - | xai | xai",
  "openai-codex+anthropic+xai+fal": "openai-codex | anthropic | - | xai | xai",
  "openai+xai+fal": "openai | openai | - | openai | openai",
  "openai+xai+fal+openai-out": "openai | - | - | openai | openai",
  "openai-codex+openai+xai+fal": "openai-codex | openai-codex | - | openai | openai",
  "anthropic+openai+xai+fal": "openai | anthropic | - | openai | openai",
  "openai-codex+anthropic+openai+xai+fal": "openai-codex | anthropic | - | openai | openai",
  "google+xai+fal": "xai | google | google | xai | xai",
  "openai-codex+google+xai+fal": "openai-codex | openai-codex | google | xai | xai",
  "anthropic+google+xai+fal": "xai | anthropic | google | xai | xai",
  "openai-codex+anthropic+google+xai+fal": "openai-codex | anthropic | google | xai | xai",
  "openai+google+xai+fal": "openai | openai | google | openai | openai",
  "openai+google+xai+fal+openai-out": "openai | google | google | openai | openai",
  "openai-codex+openai+google+xai+fal": "openai-codex | openai-codex | google | openai | openai",
  "anthropic+openai+google+xai+fal": "openai | anthropic | google | openai | openai",
  "openai-codex+anthropic+openai+google+xai+fal": "openai-codex | anthropic | google | openai | openai",
  "groq+fal": "fal | - | - | groq | microsoft",
  "openai-codex+groq+fal": "openai-codex | openai-codex | - | groq | microsoft",
  "anthropic+groq+fal": "fal | anthropic | - | groq | microsoft",
  "openai-codex+anthropic+groq+fal": "openai-codex | anthropic | - | groq | microsoft",
  "openai+groq+fal": "openai | openai | - | openai | openai",
  "openai+groq+fal+openai-out": "openai | - | - | openai | openai",
  "openai-codex+openai+groq+fal": "openai-codex | openai-codex | - | openai | openai",
  "anthropic+openai+groq+fal": "openai | anthropic | - | openai | openai",
  "openai-codex+anthropic+openai+groq+fal": "openai-codex | anthropic | - | openai | openai",
  "google+groq+fal": "google | google | google | groq | google",
  "openai-codex+google+groq+fal": "openai-codex | openai-codex | google | groq | google",
  "anthropic+google+groq+fal": "google | anthropic | google | groq | google",
  "openai-codex+anthropic+google+groq+fal": "openai-codex | anthropic | google | groq | google",
  "openai+google+groq+fal": "openai | openai | google | openai | openai",
  "openai+google+groq+fal+openai-out": "openai | google | google | openai | openai",
  "openai-codex+openai+google+groq+fal": "openai-codex | openai-codex | google | openai | openai",
  "anthropic+openai+google+groq+fal": "openai | anthropic | google | openai | openai",
  "openai-codex+anthropic+openai+google+groq+fal": "openai-codex | anthropic | google | openai | openai",
  "xai+groq+fal": "xai | - | - | xai | xai",
  "openai-codex+xai+groq+fal": "openai-codex | openai-codex | - | xai | xai",
  "anthropic+xai+groq+fal": "xai | anthropic | - | xai | xai",
  "openai-codex+anthropic+xai+groq+fal": "openai-codex | anthropic | - | xai | xai",
  "openai+xai+groq+fal": "openai | openai | - | openai | openai",
  "openai+xai+groq+fal+openai-out": "openai | - | - | openai | openai",
  "openai-codex+openai+xai+groq+fal": "openai-codex | openai-codex | - | openai | openai",
  "anthropic+openai+xai+groq+fal": "openai | anthropic | - | openai | openai",
  "openai-codex+anthropic+openai+xai+groq+fal": "openai-codex | anthropic | - | openai | openai",
  "google+xai+groq+fal": "xai | google | google | xai | xai",
  "openai-codex+google+xai+groq+fal": "openai-codex | openai-codex | google | xai | xai",
  "anthropic+google+xai+groq+fal": "xai | anthropic | google | xai | xai",
  "openai-codex+anthropic+google+xai+groq+fal": "openai-codex | anthropic | google | xai | xai",
  "openai+google+xai+groq+fal": "openai | openai | google | openai | openai",
  "openai+google+xai+groq+fal+openai-out": "openai | google | google | openai | openai",
  "openai-codex+openai+google+xai+groq+fal": "openai-codex | openai-codex | google | openai | openai",
  "anthropic+openai+google+xai+groq+fal": "openai | anthropic | google | openai | openai",
  "openai-codex+anthropic+openai+google+xai+groq+fal": "openai-codex | anthropic | google | openai | openai",
};
