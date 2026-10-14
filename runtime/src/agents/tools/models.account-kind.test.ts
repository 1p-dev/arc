/**
 * The models tool says, in the words every surface shows, what kind of account
 * is behind each provider it lists: "API" (an API key, billed per token by the
 * provider), "Subscription" (a plan or sign-in, not a pay-per-token key) or
 * "Included" (provided with Player One). On mai (2026-09-25) an API key and a
 * subscription serving the same model looked alike, and the API key was spent
 * by accident; an agent reading this tool must be able to tell them apart.
 *
 * Fixture providers throughout, and a store of their accounts written per case
 * (the auth store's path is stubbed, so no case reads a developer's own).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../../test/helpers/models.js";
import type { ModelPurposesPayload } from "../../gateway/server-methods/model-purposes.js";
import { resolveAuthStorePathForDisplay } from "../auth-profiles/paths.js";

const state = vi.hoisted(() => ({
  catalog: [] as Record<string, unknown>[],
  purposes: {} as Record<string, unknown>,
  route: undefined as Record<string, unknown> | undefined,
  usage: null as Record<string, unknown> | null,
}));

vi.mock("../auth-profiles/paths.js", () => ({ resolveAuthStorePathForDisplay: vi.fn() }));

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    fn({
      request: async (method: string) => {
        if (method === "models.list") {
          return { models: state.catalog };
        }
        if (method === "models.purposes") {
          return { revision: 1, purposes: state.purposes };
        }
        if (method === "routing.test") {
          return { route: state.route, effort: [] };
        }
        return {};
      },
    }),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({ agents: { list: [{ id: "main", default: true }], defaults: {} } }),
}));

vi.mock("../auth-profiles/onboard-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/onboard-status.js")>()),
  checkOnboardStatus: () => ({ hasCredentials: false, sources: [], providers: [] }),
}));

vi.mock("./model-routing-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./model-routing-status.js")>()),
  readRoutingUnavailableModels: async () => [],
}));

vi.mock("./session-effort.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-effort.js")>()),
  getResolvedSessionEffort: async () => null,
}));

vi.mock("../../sessions/context-usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/context-usage.js")>()),
  getSessionContextUsage: async () => state.usage,
}));

useFixtureCatalogue();

const { createModelsTool } = await import("./models.js");

// A provider each way the catalogue bills: a sign-in is the plan, every
// account is on a plan, per token only.
const SIGN_IN_PLAN = fixtureModel("oauth-priced");
const ALWAYS = fixtureModel("always-default");
const PER_TOKEN = fixtureModel("api-flagship"); // secret-scan-ok -- typed runtime value, not a literal secret
const INCLUDED = "player-one-fixture-l18";

type ToolResult = Record<string, unknown>;
type Group = { provider: string; account?: string; subscription?: boolean };

function run(params: Record<string, unknown>): Promise<ToolResult> {
  return (
    createModelsTool({ sessionKey: "agent:main:main" }).execute as (
      id: string,
      params: Record<string, unknown>,
    ) => Promise<ToolResult>
  )("call", params);
}

let storeDir: string | null = null;

function writeStore(profiles: Record<string, unknown>): void {
  storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "models-account-kind-"));
  const storePath = path.join(storeDir, "auth-profiles.json");
  fs.writeFileSync(storePath, JSON.stringify({ version: 1, profiles }));
  vi.mocked(resolveAuthStorePathForDisplay).mockReturnValue(storePath);
}

const API_KEY = (provider: string) => ({ type: "api_key", provider, key: "k" });
const SIGN_IN = (provider: string) => ({ type: "oauth", provider, access: "a", refresh: "r" });

function row(model: { provider: string; id: string; row: { name: string } }) {
  return { provider: model.provider, id: model.id, name: model.row.name };
}

beforeEach(() => {
  vi.mocked(resolveAuthStorePathForDisplay).mockReturnValue(
    path.join(os.tmpdir(), "models-account-kind-absent", "auth-profiles.json"),
  );
  state.catalog = [row(SIGN_IN_PLAN), row(ALWAYS), row(PER_TOKEN)];
  state.purposes = {};
  state.route = undefined;
  state.usage = null;
});

afterEach(() => {
  if (storeDir) {
    fs.rmSync(storeDir, { recursive: true, force: true });
    storeDir = null;
  }
});

async function groups(params: Record<string, unknown> = {}): Promise<Map<string, Group>> {
  const result = await run({ action: "list", search: "fixture", ...params });
  return new Map((result.providers as Group[]).map((group) => [group.provider, group]));
}

describe("models list: each provider's account", () => {
  it("is API for an API key and Subscription for a named sign-in on a provider that bills both ways", async () => {
    writeStore({ [`${SIGN_IN_PLAN.provider}:default`]: API_KEY(SIGN_IN_PLAN.provider) });
    expect((await groups()).get(SIGN_IN_PLAN.provider)).toMatchObject({ account: "API", subscription: false });

    writeStore({
      [`${SIGN_IN_PLAN.provider}:default`]: API_KEY(SIGN_IN_PLAN.provider),
      [`${SIGN_IN_PLAN.provider}:frank`]: SIGN_IN(SIGN_IN_PLAN.provider),
    });
    expect((await groups()).get(SIGN_IN_PLAN.provider)).toMatchObject({ account: "Subscription", subscription: true });
  });

  it("is the one kind a provider billed one way has, whatever is stored", async () => {
    writeStore({ [`${PER_TOKEN.provider}:default`]: SIGN_IN(PER_TOKEN.provider) });
    const listed = await groups();
    expect(listed.get(ALWAYS.provider)).toMatchObject({ account: "Subscription" });
    expect(listed.get(PER_TOKEN.provider)).toMatchObject({ account: "API" });
  });

  it("explains the three words in the legend", async () => {
    const result = await run({ action: "list", search: "fixture" });
    expect(String(result.legend)).toContain(
      "account = the kind of account behind the provider: API (an API key, billed per token by the provider), " +
        "Subscription (a plan or sign-in, not a pay-per-token key), Included (provided with Player One, at no cost to you).",
    );
  });

  it("says what this session's own account is", async () => {
    state.usage = { model: PER_TOKEN.id, modelProvider: PER_TOKEN.provider, pct: 10 };
    const result = await run({ action: "list", search: "fixture" });
    expect(result.current).toMatchObject({ provider: PER_TOKEN.provider, account: "API", model: PER_TOKEN.id });
  });
});

describe("models pick: each entry's account", () => {
  it("names the kind beside each model the router picks", async () => {
    state.route = {
      primary: { provider: ALWAYS.provider, model: ALWAYS.id },
      fallbacks: [PER_TOKEN.ref],
      source: "platform",
    };
    const result = await run({ action: "pick", need: "default" });
    expect((result.picks as Record<string, unknown>[]).map((pick) => [pick.model, pick.account])).toEqual([
      [ALWAYS.ref, "Subscription"],
      [PER_TOKEN.ref, "API"],
    ]);
  });
});

describe("models pick: an entry pinned to one account", () => {
  it("says that account's kind: API for the API key, though a sign-in makes the provider a subscription", async () => {
    const work = `${SIGN_IN_PLAN.provider}:work`;
    const max = `${SIGN_IN_PLAN.provider}:max`;
    writeStore({ [work]: API_KEY(SIGN_IN_PLAN.provider), [max]: SIGN_IN(SIGN_IN_PLAN.provider) });
    state.route = {
      primary: { provider: SIGN_IN_PLAN.provider, model: SIGN_IN_PLAN.id },
      fallbacks: [
        `${SIGN_IN_PLAN.ref}@${work}`,
        `${SIGN_IN_PLAN.ref}@${max}`,
        `${SIGN_IN_PLAN.ref}@${SIGN_IN_PLAN.provider}:gone`,
      ],
      source: "platform",
    };
    const result = await run({ action: "pick", need: "default" });
    expect((result.picks as Record<string, unknown>[]).map((pick) => pick.account)).toEqual([
      // Unpinned: the provider, which the sign-in makes a subscription.
      "Subscription",
      // Pinned to the API key: API.
      "API",
      "Subscription",
      // A profile the store does not hold: the provider's kind.
      "Subscription",
    ]);
  });
});

describe("models list kind=...: each provider's account", () => {
  it("relays the kind models.purposes gives, in the same words, the platform's own provider as Included", async () => {
    const answer: ModelPurposesPayload["purposes"]["transcription"] = {
      providers: [
        {
          provider: INCLUDED,
          rows: [{ id: "included-transcribe", name: "Fixture Included Transcribe" }],
          usable: true,
          accountKind: "included",
        },
        {
          provider: PER_TOKEN.provider,
          rows: [{ id: "fixture-transcribe", name: "Fixture Transcribe" }],
          usable: true,
          accountKind: "api",
        },
        { provider: "self-hosted-endpoint", rows: [{ id: "local", name: "Local" }], usable: true },
      ],
    };
    state.purposes = { transcription: answer };
    const result = await run({ action: "list", kind: "transcription" });
    const byProvider = new Map((result.providers as Group[]).map((group) => [group.provider, group]));
    expect(byProvider.get(INCLUDED)).toMatchObject({ account: "Included" });
    expect(byProvider.get(PER_TOKEN.provider)).toMatchObject({ account: "API" });
    expect(byProvider.get("self-hosted-endpoint")).not.toHaveProperty("account");
    expect(String(result.legend)).toContain("Included (provided with Player One, at no cost to you)");
  });
});
