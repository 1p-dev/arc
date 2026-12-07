import { describe, expect, it, vi } from "vitest";
import type { OnboardStatus } from "../../agents/auth-profiles/onboard-status.js";
import type { ProviderAccount } from "../../catalog/catalogue-format.js";
import { withCatalogueAccounts } from "./onboard.js";

/**
 * "Trains on your data" on each Accounts row (Use in Arc plan 02, "Training is chosen by account kind"): the row's
 * `training` is its catalogue file's `account.training` entry for the account's kind, with the file's
 * `termsCheckedAt`. Each pair is on the same provider, so only the kind picks the entry. Included accounts and sign-ins
 * held on a computer are covered too (Mai, 7 Dec 2026 06:53).
 */

const SUBSCRIPTION = {
  trains: "if_on",
  setting: "Settings › Privacy › Help improve the model",
  steps: ["Open Settings", "Turn off Help improve the model"],
  link: "https://example.com/consumer-privacy",
} as const;
const API_KEY = { trains: "no", link: "https://example.com/api-data" } as const;

const CATALOGUE: Record<string, ProviderAccount> = {
  anthropic: {
    termsCheckedAt: "2026-12",
    training: { subscription: { ...SUBSCRIPTION, steps: [...SUBSCRIPTION.steps] }, apiKey: { ...API_KEY } },
  } as ProviderAccount,
  "openai-codex": {
    termsCheckedAt: "2026-11",
    training: { subscription: { ...SUBSCRIPTION, steps: [...SUBSCRIPTION.steps] } },
  } as ProviderAccount,
  openai: { termsCheckedAt: "2026-11", training: { apiKey: { ...API_KEY } } } as ProviderAccount,
  // A file with no training facts at all.
  plainvendor: { termsNote: "Some terms." } as ProviderAccount,
  // As the real file: a subscription entry only (the PC's agy sign-in).
  "google-antigravity": {
    termsCheckedAt: "2026-12",
    training: { subscription: { ...SUBSCRIPTION, steps: [...SUBSCRIPTION.steps] } },
  } as ProviderAccount,
  // An included provider given both entries, so only the credential picks one.
  "player-one-voice": {
    termsCheckedAt: "2026-12",
    training: { subscription: { ...SUBSCRIPTION, steps: [...SUBSCRIPTION.steps] }, apiKey: { ...API_KEY } },
  } as ProviderAccount,
  // As the real file: an included plan provider with no training facts.
  "player-one-provider": { termsNote: "Included with your plan." } as ProviderAccount,
};

vi.mock("../../catalog/curated-models.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../catalog/curated-models.js")>()),
  curatedProviderAccount: (provider: string) => CATALOGUE[provider],
  curatedProviderPageLinks: () => undefined,
  curatedProviderBillingFacts: () => undefined,
}));
vi.mock("../../catalog/provider-offers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../catalog/provider-offers.js")>()),
  curatedProviderOffers: () => [],
}));

type Row = OnboardStatus["providers"][number];

const VIA = {
  adapter: "cliproxy",
  connectionProfileId: "cliproxy:default",
  prefix: "a",
  ref: "a1",
  label: "CLIProxyAPI",
};

function row(
  id: string,
  provider: string,
  type: string,
  accountKind: Row["accountKind"],
  extra: Partial<Row> = {},
): Row {
  return { id, provider, source: "profile", type, accountKind, ...extra } as Row;
}

function trainingOf(rows: Row[]): Record<string, Row["training"]> {
  const out = withCatalogueAccounts({ providers: rows } as OnboardStatus);
  return Object.fromEntries(out.providers.map((r) => [r.id, r.training]));
}

const SUBSCRIPTION_WIRE = (checkedAt: string) => ({
  trains: "if_on",
  setting: SUBSCRIPTION.setting,
  steps: [...SUBSCRIPTION.steps],
  link: SUBSCRIPTION.link,
  checkedAt,
});
const API_KEY_WIRE = (checkedAt: string) => ({ trains: "no", link: API_KEY.link, checkedAt });

describe("onboard.status training, chosen by account kind", () => {
  it("Anthropic: a Pro/Max sign-in and its router copy read subscription, an API key reads apiKey", () => {
    const training = trainingOf([
      row("anthropic:max", "anthropic", "oauth", "subscription"),
      row("anthropic:via:cliproxy:a1", "anthropic", "oauth", "subscription", {
        via: { ...VIA, ref: "a1" },
      } as Partial<Row>),
      row("anthropic:key", "anthropic", "api_key", "api"),
    ]);
    expect(training["anthropic:max"]).toEqual(SUBSCRIPTION_WIRE("2026-12"));
    expect(training["anthropic:via:cliproxy:a1"]).toEqual(SUBSCRIPTION_WIRE("2026-12"));
    expect(training["anthropic:key"]).toEqual(API_KEY_WIRE("2026-12"));
  });

  it("ChatGPT/Codex: the sign-in and router copy a6 read subscription; an OpenAI API key reads apiKey", () => {
    const training = trainingOf([
      row("openai-codex:default", "openai-codex", "oauth", "subscription"),
      row("openai-codex:via:cliproxy:a6", "openai-codex", "oauth", "subscription", {
        via: { ...VIA, ref: "a6" },
      } as Partial<Row>),
      row("openai:default", "openai", "api_key", "api"),
    ]);
    expect(training["openai-codex:default"]).toEqual(SUBSCRIPTION_WIRE("2026-11"));
    expect(training["openai-codex:via:cliproxy:a6"]).toEqual(SUBSCRIPTION_WIRE("2026-11"));
    expect(training["openai:default"]).toEqual(API_KEY_WIRE("2026-11"));
  });

  it("gives no training where the file has no entry for the kind, or no training facts at all: never a guess", () => {
    const training = trainingOf([
      // openai-codex has no apiKey entry; openai no subscription entry.
      row("openai-codex:key", "openai-codex", "api_key", "api"),
      row("openai:sub", "openai", "oauth", "subscription"),
      row("plainvendor:default", "plainvendor", "api_key", "api"),
      row("nofile:default", "nofile", "api_key", "api"),
      // A Player One plan account: included, and its file has no training facts.
      row("player-one-provider:default", "player-one-provider", "api_key", "included"),
      // A sign-in held on a computer whose file has no subscription entry.
      row("openai:machine:laptop", "openai", "machine", undefined),
    ]);
    expect(training).toEqual({
      "openai-codex:key": undefined,
      "openai:sub": undefined,
      "plainvendor:default": undefined,
      "nofile:default": undefined,
      "player-one-provider:default": undefined,
      "openai:machine:laptop": undefined,
    });
  });

  it("an included account reads the entry for its credential: a key apiKey, a sign-in subscription", () => {
    const training = trainingOf([
      // An included voice account (a platform key).
      row("player-one-voice:platform", "player-one-voice", "api_key", "included"),
      row("player-one-voice:signin", "player-one-voice", "oauth", "included"),
    ]);
    expect(training["player-one-voice:platform"]).toEqual(API_KEY_WIRE("2026-12"));
    expect(training["player-one-voice:signin"]).toEqual(SUBSCRIPTION_WIRE("2026-12"));
  });

  it("a sign-in held on a computer reads its provider's subscription entry, whatever kind the row carries", () => {
    // An Antigravity sign-in on a computer, by its id shape.
    const id = "google-antigravity:5aee3d7f336bdf22a49b0f149ea0a545d36c4f32a593b7f0e7f94149dad729bf";
    const training = trainingOf([
      row(id, "google-antigravity", "machine", undefined),
      row("google-antigravity:other-pc", "google-antigravity", "machine", "api"),
    ]);
    expect(training[id]).toEqual(SUBSCRIPTION_WIRE("2026-12"));
    expect(training["google-antigravity:other-pc"]).toEqual(SUBSCRIPTION_WIRE("2026-12"));
  });
});
