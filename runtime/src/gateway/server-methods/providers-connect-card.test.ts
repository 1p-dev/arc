import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../../test/helpers/models.js";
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
import { ErrorCodes } from "../protocol/index.js";
import { connectCardFields, providersHandlers } from "./providers.js";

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
  plugins: [] as Array<{ id: string; label: string; authKinds: string[] }>,
  upserts: [] as Array<{ profileId: string; credential: { metadata?: Record<string, string> } }>,
  linked: [] as unknown[],
}));

vi.mock("../../plugins/providers.runtime.js", () => ({ resolveAvailableProviders: () => state.plugins }));
vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({}),
}));
vi.mock("../../agents/model-provider-cache.js", () => ({
  flushModelProviderCaches: () => ({ cleared: [], failed: [] }),
}));
vi.mock("../../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles.js")>()),
  upsertAuthProfileWithLock: async (input: (typeof state.upserts)[number]) => {
    state.upserts.push(input);
    return { version: 1, profiles: {} };
  },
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

async function call(method: string, params: Record<string, unknown>): Promise<RespondCall> {
  const respond = vi.fn();
  await providersHandlers[method]({
    params,
    respond: respond as never,
    context: {} as never,
    client: null,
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

describe("what a connectable row adds for the connect card", () => {
  it("is the registry's card copy and the catalogue's account block, where each is declared", () => {
    expect(connectCardFields(notes)).toEqual({
      card: FIXTURE_KNOWN[notes].card,
      account: {
        termsNote: "The fixture's terms allow evaluation use only.",
        billingNote: "The fixture bills each request at list price.",
      },
    });
    expect(connectCardFields(plan).account?.accountPlan).toBe(true);
    expect(connectCardFields(plan).card?.endpoints).toEqual(FIXTURE_KNOWN[plan].card?.endpoints);
  });

  it("is nothing for a provider that declares neither", () => {
    expect(connectCardFields(api)).toEqual({});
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
    expect(connectCardFields(notes).card?.keyHelp.url).toBe("https://notes.fixture.invalid/keys");
    expect(connectCardFields(notes)).not.toHaveProperty("links");
  });

  it("is a copy, so a caller cannot change the registry", () => {
    const fields = connectCardFields(plan);
    if (fields.card?.endpoints) {
      (fields.card.endpoints as unknown as Array<{ label: string }>)[0].label = "changed";
    }
    if (fields.card) {
      fields.card.keyHelp.url = "https://changed.invalid";
    }
    expect(KNOWN_PROVIDERS[plan].card?.endpoints?.[0].label).toBe("Region one");
    expect(KNOWN_PROVIDERS[plan].card?.keyHelp.url).toBe("https://plan.fixture.invalid/keys");
  });
});

describe("providers.available, the connectable list", () => {
  it("lists a card-bearing provider no plugin registered, as connectable by API key", () => {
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
    expect(byId.get(linked)).toMatchObject({ links: LINKED_PAGES, card: { keyHelp: { url: LINKED_PAGES.keys } } });
    expect(byId.get("custom")).not.toHaveProperty("card");
  });
});

describe("providers.connect, answering whether the account is on a plan", () => {
  const connect = (provider: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    call("providers.connect", { provider, credentialRef: CREDENTIAL_REF, ...extra });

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
      const [okay] = await connect({ id: declinable, type: "openai_compat" }, { profileLabel: label, accountPlan });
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
