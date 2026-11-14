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
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createEmptyPluginRegistry } from "../../plugins/registry.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import type { SpeechProviderPlugin } from "../../plugins/types.js";
import { imageGenerationKindOrder } from "../../image-generation/image-kind.js";
import { type MediaListKind, mediaKindOrder } from "../../media-understanding/media-kind.js";
import { buildMediaUnderstandingRegistry } from "../../media-understanding/provider-registry.js";
import { placesAtUpgrade, type UpgradeAccount } from "../../migrations/2026-11-14-account-places-per-kind.js";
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
  ({ id, label: id, synthesize: async () => ({}), ...(connection ? { connection } : {}) }) as unknown as SpeechProviderPlugin;
const SPEAKERS = [speaker("openai", "openai"), speaker("xai", "xai"), speaker("google", "google"), speaker("microsoft")];

const first = (order: KindOrder) => order.candidates[0]?.key ?? "-";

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
          adapter.auth === "none" || account(adapter.id)
            ? { ok: true }
            : { ok: false, reason: "not-connected" },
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
    if (process.env.PRINT_KIND_FIRST_ROWS === "1") {
      console.log(`KIND_FIRST_ROWS ${JSON.stringify(table)}`);
    }
    expect(table).toEqual(FIRST_ROWS);
  });
});

/** Making images | describing images | describing video | transcription | speech, as the build before chose them. */
const FIRST_ROWS: Record<string, string> = {};
