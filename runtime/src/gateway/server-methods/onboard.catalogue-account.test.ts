import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../../test/helpers/models.js";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import type { OnboardStatus } from "../../agents/auth-profiles/onboard-status.js";
import { onboardHandlers, withCatalogueAccounts } from "./onboard.js";

/**
 * The provider panel's data (C3): every `onboard.status` row carries the
 * account block of the catalogue provider it belongs to, and a connected
 * account the operator marked as on a plan says so.
 */

const state = vi.hoisted(() => ({
  root: "",
  store: { version: 1, profiles: {} } as { version: number; profiles: Record<string, unknown> },
}));

vi.mock("../../canon/paths.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../canon/paths.js")>()),
  resolvePlayerOneStateDir: () => state.root,
  resolvePlayerOneCanonicalAuthDir: () => path.join(state.root, "auth"),
}));
vi.mock("../../agents/auth-profiles/symlinks.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/symlinks.js")>()),
  isAuthSingleStore: () => true,
}));
vi.mock("../../agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/store.js")>()),
  loadAuthProfileStoreForAgent: () => state.store,
}));
vi.mock("../../agents/auth-profiles/account-identity.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/account-identity.js")>()),
  backfillAccountProfiles: async () => {},
}));

useFixtureCatalogue();

const plan = fixtureModel("plan-default").provider;
const notes = fixtureModel("notes-default").provider;
const api = fixtureModel("api-flagship").provider;
const linked = fixtureModel("links-default").provider;
const declinable = fixtureModel("declinable-default").provider;

const apiKey = (provider: string, metadata?: Record<string, string>) => ({
  type: "api_key",
  provider,
  key: "k",
  ...(metadata ? { metadata } : {}),
});

type Row = OnboardStatus["providers"][number];

async function status(): Promise<Row[]> {
  const respond = vi.fn();
  const logGateway = { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() };
  await onboardHandlers["onboard.status"]({
    params: {},
    respond: respond as never,
    context: { logGateway } as never,
    client: null,
    req: { type: "req", id: "req-1", method: "onboard.status" },
    isWebchatConnect: () => false,
  });
  const [okay, payload] = respond.mock.calls[0] as [boolean, OnboardStatus];
  expect(okay).toBe(true);
  return payload.providers;
}

beforeEach(() => {
  state.root = fs.mkdtempSync(path.join(os.tmpdir(), "onboard-catalogue-account-"));
  state.store = { version: 1, profiles: {} };
});

afterEach(() => {
  fs.rmSync(state.root, { recursive: true, force: true });
});

describe("onboard.status rows, for the provider panel", () => {
  it("carry the catalogue's account block, and whether each account is on a plan", async () => {
    state.store.profiles = {
      [`${plan}:default`]: apiKey(plan, { accountPlan: "on" }),
      [`${plan}:work`]: apiKey(plan, { accountPlan: "off" }),
      [`${notes}:default`]: apiKey(notes),
      [`${api}:default`]: apiKey(api),
    };
    const rows = new Map((await status()).map((row) => [row.id, row]));

    expect(rows.get(`${plan}:default`)).toMatchObject({
      accountPlan: true,
      catalogueAccount: {
        termsNote: "The fixture plan's terms restrict it to interactive coding tools.",
        billingNote: "Usage past the fixture quota is billed at list price.",
        accountPlan: true,
      },
    });
    // Off, and never answered, read the same: not on a plan.
    expect(rows.get(`${plan}:work`)).not.toHaveProperty("accountPlan");
    expect(rows.get(`${plan}:work`)?.catalogueAccount?.accountPlan).toBe(true);
    expect(rows.get(`${notes}:default`)).not.toHaveProperty("accountPlan");
    expect(rows.get(`${notes}:default`)?.catalogueAccount).toEqual({
      termsNote: "The fixture's terms allow evaluation use only.",
      billingNote: "The fixture bills each request at list price.",
    });
    expect(rows.get(`${api}:default`)).not.toHaveProperty("catalogueAccount");
  });

  it("carry the catalogue's page links, never its models endpoint, and none where the file declares none", async () => {
    state.store.profiles = {
      [`${linked}:default`]: apiKey(linked),
      [`${notes}:default`]: apiKey(notes),
    };
    const rows = new Map((await status()).map((row) => [row.id, row]));
    const links = rows.get(`${linked}:default`)?.catalogueLinks;
    expect(links?.status).toBe("https://status.player-one-fixture-l9.example/");
    expect(links?.terms).toBe("https://player-one-fixture-l9.example/terms/api");
    expect(links).not.toHaveProperty("modelsEndpoint");
    // A provider with links and no account block carries only the links.
    expect(rows.get(`${linked}:default`)).not.toHaveProperty("catalogueAccount");
    expect(rows.get(`${notes}:default`)).not.toHaveProperty("catalogueLinks");
  });

  it("say an account is on the plan until it is declined, on a provider on a plan unless declined", async () => {
    state.store.profiles = {
      [`${declinable}:unanswered`]: apiKey(declinable),
      [`${declinable}:marked`]: apiKey(declinable, { accountPlan: "on" }),
      [`${declinable}:declined`]: apiKey(declinable, { accountPlan: "off" }),
      [`${notes}:declined`]: apiKey(notes, { accountPlan: "off" }),
    };
    const rows = new Map((await status()).map((row) => [row.id, row]));
    expect(rows.get(`${declinable}:unanswered`)).toMatchObject({ accountPlan: true });
    expect(rows.get(`${declinable}:marked`)).toMatchObject({ accountPlan: true });
    expect(rows.get(`${declinable}:declined`)).toMatchObject({ accountPlanDeclined: true });
    expect(rows.get(`${declinable}:declined`)).not.toHaveProperty("accountPlan");
    // A provider without the default stays as it was: an "off" says so, and never reads as on.
    expect(rows.get(`${notes}:declined`)).not.toHaveProperty("accountPlan");
  });

  it("carry the billing facts that decide the account's kind, for every provider the catalogue has a file for", async () => {
    state.store.profiles = {
      [`${api}:default`]: apiKey(api),
      [`${declinable}:default`]: apiKey(declinable),
      [`${plan}:default`]: apiKey(plan),
      ["player-one-fixture-l18:default"]: apiKey("player-one-fixture-l18"),
      ["self-hosted-endpoint:default"]: apiKey("self-hosted-endpoint"),
    };
    const rows = new Map((await status()).map((row) => [row.id, row]));
    // No billing declared: what the account block implies (none: per token).
    expect(rows.get(`${api}:default`)?.catalogueBilling).toEqual({ perToken: true, plan: false });
    expect(rows.get(`${declinable}:default`)?.catalogueBilling).toEqual({ perToken: true, plan: true });
    expect(rows.get(`${plan}:default`)?.catalogueBilling).toEqual({ perToken: true, plan: true });
    expect(rows.get(`${api}:default`)).not.toHaveProperty("catalogueIncluded");
    // The platform's own provider says so.
    expect(rows.get("player-one-fixture-l18:default")).toMatchObject({ catalogueIncluded: true });
    // A provider the catalogue has no file for carries neither, so it shows no kind.
    expect(rows.get("self-hosted-endpoint:default")).not.toHaveProperty("catalogueBilling");
    expect(rows.get("self-hosted-endpoint:default")).not.toHaveProperty("catalogueIncluded");
  });

  it("carry each stored account's own kind, so a page draws the runtime's answer for every account alike", async () => {
    state.store.profiles = {
      [`${api}:default`]: apiKey(api),
      // The fixture plan's accounts are on the plan when the operator says so.
      [`${plan}:sub`]: apiKey(plan, { accountPlan: "on" }),
      ["player-one-fixture-l18:default"]: apiKey("player-one-fixture-l18"),
    };
    const rows = new Map((await status()).map((row) => [row.id, row]));
    expect(rows.get(`${api}:default`)?.accountKind).toBe("api");
    expect(rows.get(`${plan}:sub`)?.accountKind).toBe("subscription");
    expect(rows.get("player-one-fixture-l18:default")?.accountKind).toBe("included");
  });

  it("carry the kinds of model each provider's catalogue file offers, and none for a provider with no file", async () => {
    state.store.profiles = {
      [`${api}:default`]: apiKey(api),
      ["player-one-fixture-l6:default"]: apiKey("player-one-fixture-l6"),
      ["self-hosted-endpoint:default"]: apiKey("self-hosted-endpoint"),
    };
    const rows = new Map((await status()).map((row) => [row.id, row]));
    expect(rows.get("player-one-fixture-l6:default")?.catalogueKinds).toEqual([
      "embedding",
      "speech",
      "transcription",
      "realtime-voice",
    ]);
    expect(rows.get(`${api}:default`)?.catalogueKinds).toContain("chat");
    expect(rows.get("self-hosted-endpoint:default")).not.toHaveProperty("catalogueKinds");
  });

  it("resolve an env row by its canonical provider, not the name it was found under", () => {
    const envRow: Row = {
      id: "env:FIXTURE_NOTES_KEY",
      provider: "fixture-notes-env",
      canonicalProvider: notes,
      source: "env",
      providerSwitchedOff: false,
    };
    const [row] = withCatalogueAccounts({ hasCredentials: true, sources: [], providers: [envRow] }).providers;
    expect(row.catalogueAccount?.termsNote).toBe("The fixture's terms allow evaluation use only.");
  });

  it.skipIf(!isOptionalAddonPresent("player-one-provider"))(
    "attach manifest usageKind and usageLabel through the onboard.status handler",
    async () => {
      state.store.profiles = {
        "player-one-provider:default": apiKey("player-one-provider"),
        "kimi:default": apiKey("kimi"),
      };
      const rows = new Map((await status()).map((row) => [row.id, row]));
      expect(rows.get("player-one-provider:default")).toMatchObject({
        usageKind: "cpa-key-billing",
        usageLabel: "Player One",
      });
      expect(rows.get("kimi:default")?.usageKind).toBeUndefined();
    },
  );
});
