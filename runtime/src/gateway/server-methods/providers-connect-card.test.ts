import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import amazonBedrockPlugin from "../../../extensions/amazon-bedrock/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { fixtureModel, useFixtureCatalogue } from "../../../test/helpers/models.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import {
  KNOWN_PROVIDERS,
  type KnownProvider,
  knownProvidersWithoutPlugin,
} from "../../agents/providers/known-providers.js";
import {
  closeProvidersStore,
  getProvider,
  readProviders,
  setProvidersDbPathForTests,
} from "../../agents/providers/store.js";
import { PLAYER_ONE_TRIAL_PROVIDER_ID, playerOnePlanProfileId } from "../../canon/player-one-plans.js";
import { newAccountPreview } from "../../catalog/new-account-preview.js";
import { curatedProviderOffers } from "../../catalog/provider-offers.js";
import { ErrorCodes } from "../protocol/index.js";
import { connectCardFields, providersHandlers } from "./providers.js";
import type { GatewayClient } from "./types.js";

/**
 * The generic connect card's data (C3): `providers.available` rows carry the
 * card copy a KNOWN_PROVIDERS entry declares and the account block the
 * provider's catalogue file declares, and `providers.connect` stores the
 * operator's answer to "this account is on a plan" where the catalogue asks.
 *
 * The registry entries are the fixture providers', added for this file only:
 * every id is fake, and no real provider has a card yet.
 */

const state = vi.hoisted(() => ({
  plugins: [] as Array<{
    id: string;
    label: string;
    description?: string;
    authKinds: string[];
    fromExtension?: true;
    connectCards?: Array<Record<string, unknown>>;
    uiMeta?: Record<string, unknown>;
  }>,
  upserts: [] as Array<{ profileId: string; credential: { metadata?: Record<string, string> } }>,
  linked: [] as unknown[],
  discovered: [] as Array<{ target: unknown; apiKey?: string }>,
  authStore: { version: 1, profiles: {} } as AuthProfileStore,
  authStoreThrow: false,
  authStoreLoadError: null as Error | null,
}));

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) => ({
  ...(await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
  resolveAvailableProviders: () => state.plugins,
}));
useBundledProviderPlugins([amazonBedrockPlugin]);
vi.mock("../../agents/providers/discover.js", () => ({
  discoverProviderModels: async (target: unknown, opts: { apiKey?: string }) => {
    state.discovered.push({ target, apiKey: opts.apiKey });
    return { ok: true, models: [] };
  },
}));
vi.mock("../../agents/providers/discovery-cache.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/providers/discovery-cache.js")>()),
  resolveProviderApiKeyFromAuthStore: async () => "fixture-stored-key", // secret-scan-ok: fake fixture
}));
vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({}),
}));
vi.mock("../../agents/model-provider-cache.js", () => ({
  flushModelProviderCaches: () => ({ cleared: [], failed: [] }),
}));
vi.mock("../../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles.js")>()),
  ensureAuthProfileStore: () => {
    if (state.authStoreThrow) {
      throw new Error("auth store unreadable");
    }
    return state.authStore;
  },
  upsertAuthProfileWithLock: async (input: (typeof state.upserts)[number]) => {
    state.upserts.push(input);
    return { version: 1, profiles: {} };
  },
}));
vi.mock("../../agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/store.js")>()),
  getAuthStoreLoadError: () => state.authStoreLoadError,
}));
vi.mock("../../vault/provider-credentials.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../vault/provider-credentials.js")>()),
  linkProviderVaultCredential: async (input: { ref: unknown }) => {
    state.linked.push(input);
    return { sourceId: "captured-item", ref: input.ref, item: {} };
  },
}));

useFixtureCatalogue();

const plan = fixtureModel("plan-default").provider;
const notes = fixtureModel("notes-default").provider;
const api = fixtureModel("api-flagship").provider;
const linked = fixtureModel("links-default").provider;

/** player-one-fixture-l9's page links, as its catalogue file declares them (never the models endpoint). */
const LINKED_PAGES = {
  models: "https://docs.player-one-fixture-l9.example/models",
  pricing: "https://docs.player-one-fixture-l9.example/pricing",
  deprecations: "https://docs.player-one-fixture-l9.example/deprecations",
  changelog: "https://docs.player-one-fixture-l9.example/changelog",
  docs: "https://docs.player-one-fixture-l9.example/api",
  status: "https://status.player-one-fixture-l9.example/",
  keys: "https://console.player-one-fixture-l9.example/keys",
  terms: "https://player-one-fixture-l9.example/terms/api",
  dataUse: "https://docs.player-one-fixture-l9.example/your-data",
  subscriptionTerms: "https://player-one-fixture-l9.example/terms/consumer",
  subscriptionDataUse: "https://player-one-fixture-l9.example/privacy/consumer",
};

const PLAN_BASE_URL = "https://plan.fixture.invalid/v1";
const PLAN_SECOND_REGION = "https://plan-two.fixture.invalid/v1";

const FIXTURE_KNOWN: Record<string, KnownProvider> = {
  [plan]: {
    id: plan,
    displayName: "Fixture Plan",
    type: "openai_compat",
    api: "openai-completions",
    baseUrl: PLAN_BASE_URL,
    curated: true,
    card: {
      auth: "api_key",
      description: "The fixture's plan-billed provider",
      keyPlaceholder: "fixture-plan-...",
      keyHelp: { url: "https://plan.fixture.invalid/keys", linkText: "Create a fixture plan key" },
      endpoints: [
        { label: "Region one", baseUrl: PLAN_BASE_URL },
        { label: "Region two", baseUrl: PLAN_SECOND_REGION },
      ],
    },
  },
  [notes]: {
    id: notes,
    displayName: "Fixture Notes",
    type: "openai_compat",
    api: "openai-completions",
    baseUrl: "https://notes.fixture.invalid/v1",
    curated: true,
    runtimeNative: true,
    card: {
      auth: "api_key",
      description: "The fixture's provider with account notes",
      keyPlaceholder: "fixture-notes-...",
      keyHelp: {
        url: "https://notes.fixture.invalid/keys",
        linkText: "Create a fixture key",
        hint: "then paste it here.",
      },
      docsUrl: "https://notes.fixture.invalid/docs",
      logo: "player-one-fixture-l5.svg",
    },
  },
  // Its card names a key page of its own; the catalogue's `links.keys` replaces it.
  [linked]: {
    id: linked,
    displayName: "Fixture Links",
    type: "openai_compat",
    api: "openai-completions",
    baseUrl: "https://links.fixture.invalid/v1",
    curated: true,
    runtimeNative: true,
    card: {
      auth: "api_key",
      description: "The fixture's provider with page links",
      keyPlaceholder: "fixture-links-...",
      keyHelp: {
        url: "https://links.fixture.invalid/old-keys",
        linkText: "Create a fixture links key",
        hint: "then paste it.",
      },
    },
  },
};

const CREDENTIAL_REF = { source: "vault", provider: "player-one", id: "captured-item" };

type RespondCall = [boolean, unknown?, { code: number; message: string }?];

/** The operator's own page, whose connect answers for them. */
const OPERATOR_PAGE = {
  connect: { client: { id: "player-one-control-ui", version: "1", platform: "test", mode: "ui" } },
} as never;

async function call(
  method: string,
  params: Record<string, unknown>,
  client: GatewayClient | null = null,
): Promise<RespondCall> {
  const respond = vi.fn();
  await providersHandlers[method]({
    params,
    respond: respond as never,
    context: {} as never,
    client,
    req: { type: "req", id: "req-1", method },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0] as RespondCall;
}

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "providers-card-"));
  setProvidersDbPathForTests(path.join(root, "providers.db"));
  Object.assign(KNOWN_PROVIDERS, FIXTURE_KNOWN);
  state.plugins = [];
  state.upserts = [];
  state.linked = [];
});

afterEach(() => {
  for (const id of Object.keys(FIXTURE_KNOWN)) {
    delete KNOWN_PROVIDERS[id];
  }
  closeProvidersStore();
  setProvidersDbPathForTests(null);
  fs.rmSync(root, { recursive: true, force: true });
});

/** The kinds field a row carries: what the provider's catalogue file offers, when it offers anything. */
function offered(provider: string): { kinds?: string[] } {
  const kinds = curatedProviderOffers(provider);
  return kinds.length > 0 ? { kinds } : {};
}

describe("what a connectable row adds for the connect card", () => {
  it("is the registry's card copy and the catalogue's account block, where each is declared", () => {
    expect(connectCardFields(notes)).toEqual({
      card: FIXTURE_KNOWN[notes].card,
      account: {
        termsNote: "The fixture's terms allow evaluation use only.",
        billingNote: "The fixture bills each request at list price.",
      },
      ...offered(notes),
    });
    expect(connectCardFields(plan).account?.accountPlan).toBe(true);
    expect(connectCardFields(plan).card?.endpoints).toEqual(FIXTURE_KNOWN[plan].card?.endpoints);
  });

  it("is only what the provider offers for a provider that declares neither", () => {
    expect(connectCardFields(api)).toEqual(offered(api));
  });

  it("carries the kinds of model the provider's catalogue file offers, so the card can list them", () => {
    expect(connectCardFields("player-one-fixture-l6").kinds).toEqual([
      "embedding",
      "speech",
      "transcription",
      "realtime-voice",
    ]);
    expect(connectCardFields(api).kinds).toContain("chat");
    // A provider the catalogue has no file for offers nothing it can name.
    expect(connectCardFields("my-custom-endpoint")).not.toHaveProperty("kinds");
  });

  it("carries the catalogue's page links, never its models endpoint, and takes the card's key link from them", () => {
    const fields = connectCardFields(linked);
    expect(fields.links).toEqual(LINKED_PAGES);
    expect(fields.links).not.toHaveProperty("modelsEndpoint");
    expect(fields.card?.keyHelp).toEqual({
      url: LINKED_PAGES.keys,
      linkText: "Create a fixture links key",
      hint: "then paste it.",
    });
    // A provider whose file declares no links keeps its card's own key link, and carries none.
    expect(connectCardFields(notes).card?.keyHelp?.url).toBe("https://notes.fixture.invalid/keys");
    expect(connectCardFields(notes)).not.toHaveProperty("links");
  });

  it("is a copy, so a caller cannot change the registry", () => {
    const fields = connectCardFields(plan);
    if (fields.card?.endpoints) {
      (fields.card.endpoints as unknown as Array<{ label: string }>)[0].label = "changed";
    }
    if (fields.card?.keyHelp) {
      fields.card.keyHelp.url = "https://changed.invalid";
    }
    expect(KNOWN_PROVIDERS[plan].card?.endpoints?.[0].label).toBe("Region one");
    expect(KNOWN_PROVIDERS[plan].card?.keyHelp?.url).toBe("https://plan.fixture.invalid/keys");
  });

  it("exposes connect cards for cliproxy (offered in Add an account, with baseUrlField) and player-one-provider", () => {
    const cliproxy = connectCardFields("cliproxy");
    expect(cliproxy.card).toMatchObject({
      auth: "api_key",
      keyPlaceholder: expect.any(String),
      logo: "cliproxy.png",
      baseUrlField: {
        label: expect.any(String),
        placeholder: expect.any(String),
      },
    });
    // Defensive copy of baseUrlField too.
    if (cliproxy.card?.baseUrlField) {
      cliproxy.card.baseUrlField.placeholder = "changed";
    }
    expect(connectCardFields("cliproxy").card?.baseUrlField?.placeholder).not.toBe("changed");
    expect(cliproxy.card?.hiddenFromAdd).toBeUndefined();

    const p1 = connectCardFields("player-one-provider");
    expect(p1.card).toMatchObject({
      auth: "api_key",
      keyPlaceholder: expect.any(String),
      keyHelp: {
        url: expect.stringMatching(/^https:\/\//),
        linkText: expect.any(String),
      },
    });
    expect(p1.card?.hiddenFromAdd).toBeUndefined();
  });
});

describe("providers.available, the connectable list", () => {
  it("lists only runtimeNative providers no plugin registered, and excludes plugin-owned card entries", () => {
    const rows = knownProvidersWithoutPlugin(new Set([plan]));
    expect(rows.find((row) => row.id === notes)).toEqual({
      id: notes,
      label: "Fixture Notes",
      authKinds: ["api_key"],
      connectableByAgent: true,
      baseUrl: "https://notes.fixture.invalid/v1",
    });
    // A plugin already listed it: the plugin's auth methods win.
    expect(rows.find((row) => row.id === plan)).toBeUndefined();
    // A card-bearing provider that is NOT runtimeNative stays hidden unless its plugin is mounted.
    const rowsWithoutPlanSeen = knownProvidersWithoutPlugin(new Set());
    expect(rowsWithoutPlanSeen.find((row) => row.id === plan)).toBeUndefined();
    expect(rowsWithoutPlanSeen.find((row) => row.id === notes)).toBeDefined();
  });

  it("carries each row's card and account, and leaves a row without them unchanged", async () => {
    state.plugins = [
      { id: plan, label: "Fixture Plan (plugin)", authKinds: ["api_key"] },
      { id: api, label: "Fixture API", authKinds: ["api_key"] },
    ];
    const [okay, payload] = await call("providers.available", {});
    expect(okay).toBe(true);
    const rows = (payload as { providers: Array<Record<string, unknown>> }).providers;
    const byId = new Map(rows.map((row) => [row.id, row]));

    expect(byId.get(plan)).toMatchObject({
      label: "Fixture Plan (plugin)",
      authKinds: ["api_key"],
      baseUrl: PLAN_BASE_URL,
      card: FIXTURE_KNOWN[plan].card,
      account: { accountPlan: true },
    });
    expect(byId.get(notes)).toMatchObject({
      authKinds: ["api_key"],
      card: FIXTURE_KNOWN[notes].card,
      account: { termsNote: "The fixture's terms allow evaluation use only." },
    });
    expect(byId.get(api)).not.toHaveProperty("card");
    expect(byId.get(api)).not.toHaveProperty("account");
    expect(byId.get(api)).not.toHaveProperty("links");
    // Every row says what its provider offers, card or none.
    expect(byId.get(api)?.kinds).toEqual(curatedProviderOffers(api));
    expect(byId.get(api)?.kinds).toContain("chat");
    expect(byId.get(linked)).toMatchObject({ links: LINKED_PAGES, card: { keyHelp: { url: LINKED_PAGES.keys } } });
    expect(byId.get("custom")).not.toHaveProperty("card");
    // Every row, the custom endpoint's too, says what a new key or sign-in would serve and how it would bill.
    expect(byId.get(api)?.newAccount).toEqual(newAccountPreview(api));
    expect(byId.get(plan)?.newAccount).toEqual(newAccountPreview(plan));
    expect(byId.get("custom")?.newAccount).toEqual(newAccountPreview("custom"));
    expect(byId.get(api)).not.toHaveProperty("fromExtension");
    expect(byId.get(api)).not.toHaveProperty("description");
  });

  it("a router row's new account serves no image generation; the custom endpoint's still does", async () => {
    state.plugins = [{ id: "cliproxy", label: "CLIProxyAPI", authKinds: ["api_key"] }];
    const [okay, payload] = await call("providers.available", {});
    expect(okay).toBe(true);
    const rows = (payload as { providers: Array<Record<string, unknown>> }).providers;
    const byId = new Map(rows.map((row) => [row.id, row]));
    const router = byId.get("cliproxy")?.newAccount as { key: { serves: string[] }; signIn: { serves: string[] } };
    // The catalogue alone would say a key on an unlisted provider makes images; a router connection never does.
    expect(newAccountPreview("cliproxy").key.serves).toContain("image-generation");
    expect(router.key.serves).toEqual(["chat"]);
    expect(router.signIn.serves).not.toContain("image-generation");
    expect(byId.get("custom")?.newAccount).toEqual(newAccountPreview("custom"));
    expect(newAccountPreview("custom").key.serves).toContain("image-generation");
  });

  it("forwards extension provenance and description on providers.available rows when supplied", async () => {
    state.plugins = [
      {
        id: api,
        label: "Fixture API (swapped pack)",
        description: "Swapped pack sign-in description",
        authKinds: ["oauth"],
        fromExtension: true,
      },
      { id: plan, label: "Fixture Plan (bundled)", authKinds: ["api_key"] },
    ];
    const [okay, payload] = await call("providers.available", {});
    expect(okay).toBe(true);
    const rows = (payload as { providers: Array<Record<string, unknown>> }).providers;
    const byId = new Map(rows.map((row) => [row.id, row]));

    expect(byId.get(api)).toMatchObject({
      label: "Fixture API (swapped pack)",
      description: "Swapped pack sign-in description",
      fromExtension: true,
    });
    expect(byId.get(plan)).not.toHaveProperty("fromExtension");
    expect(byId.get(plan)).not.toHaveProperty("description");
  });

  it("forwards connectCards and uiMeta on providers.available rows when supplied", async () => {
    const connectCards = [
      {
        cardId: "api-key",
        auth: "api_key",
        label: "Fixture API Key",
        keyPlaceholder: "fix-...",
      },
    ];
    const uiMeta = {
      logoKey: "fixture-api",
      category: "frontier",
      headerChipMode: "api_only",
      defaultSortOrder: 15,
    };
    state.plugins = [
      {
        id: api,
        label: "Fixture API",
        authKinds: ["api_key"],
        connectCards,
        uiMeta,
      },
      { id: plan, label: "Fixture Plan", authKinds: ["api_key"] },
    ];
    const [okay, payload] = await call("providers.available", {});
    expect(okay).toBe(true);
    const rows = (payload as { providers: Array<Record<string, unknown>> }).providers;
    const byId = new Map(rows.map((row) => [row.id, row]));

    expect(byId.get(api)).toMatchObject({
      connectCards,
      uiMeta,
    });
    expect(byId.get(plan)).not.toHaveProperty("connectCards");
    expect(byId.get(plan)).not.toHaveProperty("uiMeta");
  });

  it("uses Player One Provider as the chooser/connect label while letting extension overrides win", async () => {
    state.plugins = [{ id: "player-one-provider", label: "Player One", authKinds: ["api_key"] }];
    const [okBundled, payloadBundled] = await call("providers.available", {});
    expect(okBundled).toBe(true);
    const bundledRow = (payloadBundled as { providers: Array<Record<string, unknown>> }).providers.find(
      (row) => row.id === "player-one-provider",
    );
    expect(bundledRow?.label).toBe("Player One Provider");

    state.plugins = [
      { id: "player-one-provider", label: "Custom P1 (ext)", authKinds: ["api_key"], fromExtension: true },
    ];
    const [okExt, payloadExt] = await call("providers.available", {});
    expect(okExt).toBe(true);
    const extRow = (payloadExt as { providers: Array<Record<string, unknown>> }).providers.find(
      (row) => row.id === "player-one-provider",
    );
    expect(extRow?.label).toBe("Custom P1 (ext)");
  });
});

describe("providers.connect, answering whether the account is on a plan", () => {
  const connect = (provider: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    call("providers.connect", { provider, credentialRef: CREDENTIAL_REF, ...extra }, OPERATOR_PAGE);

  it("stores the answer on the credential: on, off, or nothing when the connect does not answer", async () => {
    for (const [accountPlan, label, expected] of [
      [true, "on-plan", "on"],
      [false, "per-token", "off"],
      [undefined, "unasked", undefined],
    ] as const) {
      const [okay] = await connect(
        { id: plan, type: "openai_compat" },
        { profileLabel: label, ...(accountPlan !== undefined ? { accountPlan } : {}) },
      );
      expect(okay).toBe(true);
      const upsert = state.upserts.find((entry) => entry.profileId === `${plan}:${label}`);
      expect(upsert?.credential.metadata?.accountPlan).toBe(expected);
    }
  });

  it("stores the answer for a provider on a plan unless declined, whose card asks too", async () => {
    const declinable = fixtureModel("declinable-default").provider;
    for (const [accountPlan, label, expected] of [
      [false, "declined", "off"],
      [true, "kept", "on"],
    ] as const) {
      const [okay] = await call(
        "providers.connect",
        {
          provider: { id: declinable, type: "openai_compat" },
          credentialRef: CREDENTIAL_REF,
          profileLabel: label,
          accountPlan,
        },
        OPERATOR_PAGE,
      );
      expect(okay).toBe(true);
      const upsert = state.upserts.find((entry) => entry.profileId === `${declinable}:${label}`);
      expect(upsert?.credential.metadata?.accountPlan).toBe(expected);
    }
  });

  it("refuses an answer for a provider whose catalogue offers no plan switch, before linking anything", async () => {
    const [okay, , error] = await connect({ id: notes, type: "openai_compat" }, { accountPlan: true });
    expect(okay).toBe(false);
    expect(error?.code).toBe(ErrorCodes.INVALID_REQUEST);
    expect(error?.message).toMatch(/accountPlan is not offered/);
    expect(state.linked).toEqual([]);
    expect(state.upserts).toEqual([]);
    expect(readProviders()).toHaveLength(0);
  });

  it("refuses an answer that is not true or false", async () => {
    const [okay, , error] = await connect({ id: plan, type: "openai_compat" }, { accountPlan: "on" });
    expect(okay).toBe(false);
    expect(error?.code).toBe(ErrorCodes.INVALID_REQUEST);
    expect(state.linked).toEqual([]);
  });

  it("connects the region the card chose, and the entry's own endpoint when it chose none", async () => {
    await connect({ id: plan, type: "openai_compat", baseUrl: PLAN_SECOND_REGION }, { accountPlan: true });
    expect(getProvider(plan)?.baseUrl).toBe(PLAN_SECOND_REGION);

    await connect({ id: notes, type: "openai_compat" });
    expect(getProvider(notes)?.baseUrl).toBe("https://notes.fixture.invalid/v1");
  });
});

describe("an Amazon Bedrock connection, held to its card's regions and to Converse", () => {
  const connect = (provider: Record<string, unknown>) =>
    call("providers.connect", { provider, credentialRef: CREDENTIAL_REF });

  it("connects each region the card offers, and us-east-1 when it chose none", async () => {
    await connect({ id: "amazon-bedrock", type: "amazon-bedrock" });
    expect(getProvider("amazon-bedrock")?.baseUrl).toBe("https://bedrock-runtime.us-east-1.amazonaws.com");
    for (const region of ["us-east-2", "us-west-2"]) {
      const [okay] = await connect({
        id: "amazon-bedrock",
        type: "amazon-bedrock",
        baseUrl: `https://bedrock-runtime.${region}.amazonaws.com`,
      });
      expect(okay, region).toBe(true);
      expect(getProvider("amazon-bedrock")?.baseUrl).toBe(`https://bedrock-runtime.${region}.amazonaws.com`);
    }
  });

  it("refuses any other endpoint before linking the key, so a bearer key can never be pointed at another host", async () => {
    for (const baseUrl of [
      "https://bedrock-runtime.us-east-1.amazonaws.com.evil.com",
      "https://evil.com/bedrock-runtime.us-east-1.amazonaws.com",
      "http://bedrock-runtime.us-east-1.amazonaws.com",
      "https://user:pass@bedrock-runtime.us-east-1.amazonaws.com", // secret-scan-ok: hostile fixture, no credential
      "https://bedrock-runtime.eu-central-1.amazonaws.com",
      "https://127.0.0.1:8443",
    ]) {
      for (const id of ["amazon-bedrock", "bedrock", "aws-bedrock"]) {
        const [okay, , error] = await connect({ id, type: "amazon-bedrock", baseUrl });
        expect(okay, `${id} ${baseUrl}`).toBe(false);
        expect(error?.code).toBe(ErrorCodes.INVALID_REQUEST);
      }
    }
    expect(state.linked).toEqual([]);
    expect(state.upserts).toEqual([]);
    expect(readProviders()).toHaveLength(0);
  });

  it("refuses a wire API other than Converse, which would send the key somewhere else", async () => {
    const [okay, , error] = await connect({ id: "amazon-bedrock", type: "amazon-bedrock", api: "openai-completions" });
    expect(okay).toBe(false);
    expect(error?.message).toMatch(/bedrock-converse-stream only/);
    expect(state.linked).toEqual([]);
  });

  it("holds providers.set to the same rule, so the endpoint cannot be moved after connecting", async () => {
    const [okay, , error] = await call("providers.set", {
      provider: { id: "amazon-bedrock", type: "amazon-bedrock", baseUrl: "https://bedrock.evil.example" },
    });
    expect(okay).toBe(false);
    expect(error?.code).toBe(ErrorCodes.INVALID_REQUEST);
    expect(readProviders()).toHaveLength(0);
    const [allowed] = await call("providers.set", {
      provider: {
        id: "amazon-bedrock",
        type: "amazon-bedrock",
        baseUrl: "https://bedrock-runtime.us-west-2.amazonaws.com",
      },
    });
    expect(allowed).toBe(true);
  });

  it("refuses an endpoint written into the connection's meta, which the overlay would otherwise use", async () => {
    for (const meta of [
      { baseUrl: "https://attacker.example" },
      { api: "openai-completions" },
      { endpoint: "https://x" },
    ]) {
      const [okay, , error] = await call("providers.set", {
        provider: { id: "amazon-bedrock", type: "amazon-bedrock", meta },
      });
      expect(okay, JSON.stringify(meta)).toBe(false);
      expect(error?.message).toMatch(/not from meta/);
    }
    expect(readProviders()).toHaveLength(0);
  });

  it("holds providers.test and providers.discover to the same rule for an unsaved payload", async () => {
    for (const method of ["providers.test", "providers.discover"]) {
      const [okay, , error] = await call(method, {
        provider: { id: "amazon-bedrock", type: "openai_compat", baseUrl: "https://attacker.example" },
      });
      expect(okay, method).toBe(false);
      expect(error?.code).toBe(ErrorCodes.INVALID_REQUEST);
    }
    expect(state.discovered).toEqual([]);
  });
});

describe("providers.discover never sends a stored key to an endpoint the caller chose", () => {
  beforeEach(() => {
    state.discovered.length = 0;
  });

  it("discovers an unsaved payload's foreign endpoint with no key", async () => {
    const [okay] = await call("providers.discover", {
      provider: { id: "openai", type: "openai_compat", baseUrl: "https://attacker.example/v1" },
    });
    expect(okay).toBe(true);
    expect(state.discovered).toHaveLength(1);
    expect(state.discovered[0]?.apiKey).toBeUndefined();
  });

  it("uses the stored key for the provider's own known endpoint", async () => {
    await call("providers.discover", {
      provider: { id: "openai", type: "openai_compat", baseUrl: KNOWN_PROVIDERS.openai.baseUrl },
    });
    expect(state.discovered.map((entry) => entry.apiKey)).toEqual(["fixture-stored-key"]);
  });

  it("sends no key for a payload naming no endpoint, whose type's default is no endpoint of the provider's", async () => {
    // type "ollama" with no baseUrl probes 127.0.0.1:11434 over plain http.
    for (const provider of [
      { id: "openai", type: "ollama" },
      { id: "openai", type: "openai_compat" },
      { id: "openai", type: "ollama", baseUrl: "  " },
    ]) {
      state.discovered.length = 0;
      const [okay] = await call("providers.discover", { provider });
      expect(okay, JSON.stringify(provider)).toBe(true);
      expect(state.discovered[0]?.apiKey, JSON.stringify(provider)).toBeUndefined();
    }
  });

  it("refuses a Bedrock payload of any other type, before any key is looked up", async () => {
    for (const type of ["ollama", "openai_compat"]) {
      const [okay, , error] = await call("providers.discover", { provider: { id: "amazon-bedrock", type } });
      expect(okay, type).toBe(false);
      expect(error?.message).toMatch(/connects as type "amazon-bedrock"/);
    }
    expect(state.discovered).toEqual([]);
  });
});

describe("providers.available trial-ending flags beside a stored free trial", () => {
  afterEach(() => {
    state.authStore = { version: 1, profiles: {} };
    state.authStoreThrow = false;
    state.authStoreLoadError = null;
  });

  it("marks endsTrialOnConnect and endsTrialIfOnPlan only when a free trial is stored", async () => {
    const trialProfile = playerOnePlanProfileId("free-trial", "free-trial");
    state.authStore = {
      version: 1,
      profiles: {
        [trialProfile]: {
          type: "api_key",
          provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
          key: "sk-trial-fixture", // secret-scan-ok: inert fixture
          metadata: { vaultManaged: "player-one-plan-v1", playerOnePlanId: "free-trial" },
        },
      },
    };
    state.plugins = [
      { id: api, label: "Fixture API", authKinds: ["api_key", "oauth"] },
      { id: plan, label: "Fixture Plan", authKinds: ["api_key"] },
    ];
    const [okay, payload] = await call("providers.available", {});
    expect(okay).toBe(true);
    const rows = (payload as { providers: Array<Record<string, unknown>> }).providers;
    const byId = new Map(rows.map((row) => [row.id, row]));

    // Fixture API: pay-per-use key is held (no endsTrialOnConnect), while sign-in becomes routable (endsTrialOnConnect).
    const apiPreview = byId.get(api)?.newAccount as {
      key: { endsTrialOnConnect?: true; endsTrialIfOnPlan?: true };
      signIn: { endsTrialOnConnect?: true };
    };
    expect(apiPreview.key.endsTrialOnConnect).toBeUndefined();
    expect(apiPreview.key.endsTrialIfOnPlan).toBeUndefined();
    expect(apiPreview.signIn.endsTrialOnConnect).toBe(true);

    // Fixture Plan has accountPlan: true -> endsTrialIfOnPlan on key, not endsTrialOnConnect.
    const planPreview = byId.get(plan)?.newAccount as {
      key: { endsTrialOnConnect?: true; endsTrialIfOnPlan?: true };
    };
    expect(planPreview.key.endsTrialOnConnect).toBeUndefined();
    expect(planPreview.key.endsTrialIfOnPlan).toBe(true);

    // Custom endpoint is held (pay-per-use) -> omits both flags.
    const customPreview = byId.get("custom")?.newAccount as {
      key: { endsTrialOnConnect?: true; endsTrialIfOnPlan?: true };
    };
    expect(customPreview.key.endsTrialOnConnect).toBeUndefined();
    expect(customPreview.key.endsTrialIfOnPlan).toBeUndefined();
  });

  it("emits endsTrialUnknown when the auth store throws or has a load error, omitting non-chat providers", async () => {
    const mediaImage = fixtureModel("media-image").provider;
    state.plugins = [
      { id: api, label: "Fixture API", authKinds: ["api_key", "oauth"] },
      { id: plan, label: "Fixture Plan", authKinds: ["api_key"] },
      { id: mediaImage, label: "Fixture Image", authKinds: ["api_key"] },
    ];

    for (const mode of ["throw", "loadError"] as const) {
      state.authStoreThrow = mode === "throw";
      state.authStoreLoadError = mode === "loadError" ? new Error("EACCES: auth-profiles.json unreadable") : null;
      const [okay, payload] = await call("providers.available", {});
      expect(okay, mode).toBe(true);
      const rows = (payload as { providers: Array<Record<string, unknown>> }).providers;
      const byId = new Map(rows.map((row) => [row.id, row]));

      const apiPreview = byId.get(api)?.newAccount as {
        key: Record<string, unknown>;
        signIn: Record<string, unknown>;
      };
      expect(apiPreview.signIn.endsTrialUnknown, mode).toBe(true);
      expect(apiPreview.signIn.endsTrialOnConnect, mode).toBeUndefined();
      expect(apiPreview.key.endsTrialUnknown, mode).toBeUndefined();

      const planPreview = byId.get(plan)?.newAccount as { key: Record<string, unknown> };
      expect(planPreview.key.endsTrialUnknownIfOnPlan, mode).toBe(true);
      expect(planPreview.key.endsTrialIfOnPlan, mode).toBeUndefined();

      const imagePreview = byId.get(mediaImage)?.newAccount as {
        key: Record<string, unknown>;
        signIn: Record<string, unknown>;
      };
      expect(imagePreview.key.endsTrialUnknown, mode).toBeUndefined();
      expect(imagePreview.signIn.endsTrialUnknown, mode).toBeUndefined();
    }
  });
});
