import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveAuthStorePathForDisplay } from "../auth-profiles/paths.js";
import { isSubscriptionServedByStore } from "../subscription-served.js";
import { isSubscriptionServed } from "./model-billing.js";

/**
 * The auth-store PATH is stubbed so each case can point at its own fixture.
 *
 * In the plugin this suite got that for free: it imported the path helper
 * through `easy/plugin-sdk/agent-runtime`, and the plugin harness aliases every
 * seam subpath to a `vi.fn()` mock. In the runtime the module is real, so the
 * mock has to be stated -- otherwise `vi.mocked(...)` throws and, worse, a
 * version that merely stopped throwing would read the DEVELOPER'S OWN auth
 * store. Only the path is stubbed; the reading and the classification are the
 * real ones.
 */
vi.mock("../auth-profiles/paths.js", () => ({
  resolveAuthStorePathForDisplay: vi.fn(),
}));

/**
 * #524 (Zendesk 2381): a customer's active Claude Max 20x account, connected
 * through Claude Code OAuth, was classified non-subscription for automatic
 * routing while its own account row showed the Max plan. The lookup only ever
 * inspected `anthropic:default`, so a Max account connected as a second or
 * named account could not be seen.
 *
 * The question is asked of the PROVIDER, so every row below is a store shape
 * for one instance and the claim is: any OAuth credential of that provider
 * proves the subscription.
 */

let storeDir: string | null = null;

const writeStore = (profiles: Record<string, unknown>): void => {
  storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "model-billing-"));
  const storePath = path.join(storeDir, "auth-profiles.json");
  fs.writeFileSync(storePath, JSON.stringify({ version: 1, profiles }));
  vi.mocked(resolveAuthStorePathForDisplay).mockReturnValue(storePath);
};

beforeEach(() => {
  vi.mocked(resolveAuthStorePathForDisplay).mockReset();
  // Default posture: no readable store at all.
  vi.mocked(resolveAuthStorePathForDisplay).mockReturnValue(
    path.join(os.tmpdir(), "model-billing-absent", "auth-profiles.json"),
  );
});

afterEach(() => {
  if (storeDir) {
    fs.rmSync(storeDir, { recursive: true, force: true });
    storeDir = null;
  }
});

const OAUTH = (provider: string) => ({ type: "oauth", provider, access: "x", refresh: "y" });
const API_KEY = (provider: string) => ({ type: "api_key", provider, key: "sk-test" });

describe("isSubscriptionServed: any OAuth credential of the provider proves the subscription", () => {
  it.each([
    {
      name: "the Max account is a NAMED account, not :default (the #524 shape)",
      profiles: { "anthropic:frank": OAUTH("anthropic") },
      provider: "anthropic",
      expected: true,
    },
    {
      name: "mixed instance: an API key holds :default and the Max account sits beside it",
      profiles: {
        "anthropic:default": API_KEY("anthropic"),
        "anthropic:frank": OAUTH("anthropic"),
      },
      provider: "anthropic",
      expected: true,
    },
    {
      name: "the only Anthropic credential is an API key",
      profiles: { "anthropic:default": API_KEY("anthropic") },
      provider: "anthropic",
      expected: false,
    },
    {
      name: "a legacy row with no provider field falls back to its id prefix",
      profiles: { "anthropic:legacy": { type: "oauth", access: "x" } },
      provider: "anthropic",
      expected: true,
    },
    {
      name: "a row named like Anthropic but belonging to another provider does not count",
      profiles: { "anthropic:borrowed-id": OAUTH("openai") },
      provider: "anthropic",
      expected: false,
    },
    {
      name: "provider ids are matched case- and whitespace-insensitively",
      profiles: { "anthropic:frank": { type: "OAuth", provider: " Anthropic " } },
      provider: "ANTHROPIC",
      expected: true,
    },
    {
      name: "xai is the same rule",
      profiles: { "xai:default": OAUTH("xai") },
      provider: "xai",
      expected: true,
    },
    {
      name: "a per-token provider is never subscription-served, OAuth or not",
      profiles: { "google:default": OAUTH("google") },
      provider: "google",
      expected: false,
    },
  ])("$name", ({ profiles, provider, expected }) => {
    writeStore(profiles);
    expect(isSubscriptionServed(provider)).toBe(expected);
  });

  it("classifies always-subscription providers without consulting the store at all", () => {
    for (const provider of ["openai-codex", "cloud-ollama", "kimi", "kimi-code", "kimi-coding"]) {
      expect(isSubscriptionServed(provider)).toBe(true);
    }
    expect(vi.mocked(resolveAuthStorePathForDisplay)).not.toHaveBeenCalled();
  });

  it("leaves an OAuth-subscription provider unclassified when the store cannot be read", () => {
    // Unreadable state must read as "not proven", never throw.
    expect(isSubscriptionServed("anthropic")).toBe(false);
  });

  it("survives a malformed store without throwing", () => {
    storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "model-billing-"));
    const storePath = path.join(storeDir, "auth-profiles.json");
    fs.writeFileSync(storePath, "{not json");
    vi.mocked(resolveAuthStorePathForDisplay).mockReturnValue(storePath);
    expect(isSubscriptionServed("anthropic")).toBe(false);
  });

  // Added by chunk 11 before the move: the two claims the module's header makes
  // that nothing here held.

  it("is unaffected by AVAILABILITY: a disabled or cooled account still proves the plan", () => {
    // The header states this as a separate axis, and it is the one that would
    // reintroduce #524 from the other direction: an operator who switches an
    // account off for the afternoon has not stopped paying for the plan, and a
    // routing decision that says otherwise sends the turn to a per-token model.
    writeStore({
      "anthropic:frank": {
        ...OAUTH("anthropic"),
        disabled: true,
        cooldownUntil: "2099-01-01T00:00:00.000Z",
      },
    });
    expect(isSubscriptionServed("anthropic")).toBe(true);
  });

  it.each([
    ["a profiles value that is not an object", { version: 1, profiles: [] }],
    ["no profiles key at all", { version: 1 }],
    ["a null credential", { version: 1, profiles: { "anthropic:default": null } }],
    ["a scalar credential", { version: 1, profiles: { "anthropic:default": "oauth" } }],
  ])("reads %s as unclassified rather than throwing", (_label, document) => {
    // A malformed STORE was covered; a well-formed store with malformed
    // CONTENTS was not, and the loop walks `Object.entries` of whatever it
    // finds. Each of these reaches a different guard.
    storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "model-billing-"));
    const storePath = path.join(storeDir, "auth-profiles.json");
    fs.writeFileSync(storePath, JSON.stringify(document));
    vi.mocked(resolveAuthStorePathForDisplay).mockReturnValue(storePath);
    expect(() => isSubscriptionServed("anthropic")).not.toThrow();
    expect(isSubscriptionServed("anthropic")).toBe(false);
  });
});

describe("isSubscriptionServedByStore: the same answer from the auth store already in memory", () => {
  const cases: Array<{ profiles: Record<string, unknown>; provider: string }> = [
    { profiles: { "anthropic:frank": OAUTH("anthropic") }, provider: "anthropic" },
    {
      profiles: { "anthropic:default": API_KEY("anthropic"), "anthropic:frank": OAUTH("anthropic") },
      provider: "anthropic",
    },
    { profiles: { "anthropic:default": API_KEY("anthropic") }, provider: "anthropic" },
    { profiles: { "anthropic:legacy": { type: "oauth", access: "x" } }, provider: "anthropic" },
    { profiles: { "anthropic:borrowed-id": OAUTH("openai") }, provider: "anthropic" },
    { profiles: { "anthropic:frank": { type: "OAuth", provider: " Anthropic " } }, provider: "ANTHROPIC" },
    { profiles: { "xai:default": OAUTH("xai") }, provider: "xai" },
    { profiles: { "google:default": OAUTH("google") }, provider: "google" },
    { profiles: {}, provider: "openai-codex" },
    { profiles: {}, provider: "anthropic" },
  ];

  it("agrees with the file-reading predicate on every store shape it classifies", () => {
    for (const { profiles, provider } of cases) {
      writeStore(profiles);
      expect(isSubscriptionServedByStore(provider, { profiles }), JSON.stringify({ provider, profiles })).toBe(
        isSubscriptionServed(provider),
      );
    }
  });

  it("reads no file: it answers from the store it is handed, or none", () => {
    vi.mocked(resolveAuthStorePathForDisplay).mockClear();
    expect(isSubscriptionServedByStore("anthropic", { profiles: { "anthropic:frank": OAUTH("anthropic") } })).toBe(
      true,
    );
    expect(isSubscriptionServedByStore("anthropic", undefined)).toBe(false);
    expect(isSubscriptionServedByStore("kimi", undefined)).toBe(true);
    expect(vi.mocked(resolveAuthStorePathForDisplay)).not.toHaveBeenCalled();
  });
});
