import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `isSubscriptionServed` answers "are this provider's models plan-billed on
 * this instance", which the `models` and `routing` tools put in front of the
 * agent. It had four cases, all on the static alias table, and none on the
 * half that carries the incident.
 *
 * The incident (#524, Zendesk 2381): an active Claude Max account read as
 * non-subscription because the lookup only ever inspected `anthropic:default`.
 * A Max account connected as a second or named account was invisible while its
 * own account row still showed the Max plan. The rules that came out of it, and
 * that these cases pin:
 *
 *  - the question is asked of the PROVIDER, so ANY stored credential answers it,
 *    not a representative one;
 *  - the credential's own `provider` field decides which provider a row belongs
 *    to; the profile-id prefix is only a fallback for legacy rows that carry no
 *    provider, because ids are operator-nameable and a renamed row must still
 *    resolve;
 *  - availability is a SEPARATE axis: a disabled or cooled account still proves
 *    the instance has the subscription;
 *  - env and config credentials carry no credential type, so they can neither
 *    establish nor deny a subscription;
 *  - an unreadable store leaves the provider unclassified rather than throwing.
 */

let storePath: string;
let tmpDir: string;

vi.mock("easy/plugin-sdk/agent-runtime", () => ({
  resolveAuthStorePathForDisplay: () => storePath,
}));

const { isSubscriptionServed } = await import("../../plugin/src/tools/model-billing.js");

function writeStore(profiles: Record<string, unknown>): void {
  fs.writeFileSync(storePath, JSON.stringify({ profiles }), "utf-8");
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "model-billing-"));
  storePath = path.join(tmpDir, "auth-profiles.json");
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("model billing provider aliases", () => {
  it.each(["kimi", "kimi-code", "kimi-coding"])(
    "classifies %s as Kimi Code subscription routing",
    (provider) => {
      expect(isSubscriptionServed(provider)).toBe(true);
    },
  );

  it("keeps Kimi API pay as you go", () => {
    expect(isSubscriptionServed("moonshot")).toBe(false);
  });

  it.each(["openai-codex", "cloud-ollama"])(
    "classifies %s as always plan-billed, with no store read at all",
    (provider) => {
      // No store file exists in this case: these providers only ever work
      // against a subscription, so the answer cannot depend on the store.
      expect(fs.existsSync(storePath)).toBe(false);
      expect(isSubscriptionServed(provider)).toBe(true);
    },
  );

  it.each(["openai", "google", "openrouter", "deepseek", ""])(
    "classifies %s as per-token regardless of the store",
    (provider) => {
      writeStore({ "openai:default": { type: "oauth", provider: "openai" } });
      expect(isSubscriptionServed(provider)).toBe(false);
    },
  );

  it("normalises the provider argument (case and surrounding space)", () => {
    expect(isSubscriptionServed("  OpenAI-Codex ")).toBe(true);
  });
});

describe("OAuth-gated providers read the whole store (#524)", () => {
  it("answers from a NON-default account, which is the account #524 could not see", () => {
    writeStore({
      "anthropic:5eed0004": { type: "oauth", provider: "anthropic" },
    });
    expect(isSubscriptionServed("anthropic")).toBe(true);
  });

  it("answers from an operator-renamed row, whose id prefix is not the provider", () => {
    // Ids are operator-nameable. The credential's own `provider` field is what
    // decides; a row named "work-account:main" still belongs to xai.
    writeStore({ "work-account:main": { type: "oauth", provider: "xai" } });
    expect(isSubscriptionServed("xai")).toBe(true);
  });

  it("falls back to the id prefix ONLY for a legacy row that carries no provider", () => {
    writeStore({ "anthropic:default": { type: "oauth" } });
    expect(isSubscriptionServed("anthropic")).toBe(true);
  });

  it("does not let the id prefix override a stated provider", () => {
    // A row whose id says anthropic but whose credential says openai belongs
    // to openai. Taking the prefix here would resurrect the #524 class from the
    // other direction: a renamed row answering for the wrong provider.
    writeStore({ "anthropic:stale-name": { type: "oauth", provider: "openai" } });
    expect(isSubscriptionServed("anthropic")).toBe(false);
  });

  it("ignores non-OAuth credentials: an API key is per-token, not a subscription", () => {
    writeStore({
      "anthropic:default": { type: "api-key", provider: "anthropic" },
      "anthropic:second": { type: "apikey", provider: "anthropic" },
    });
    expect(isSubscriptionServed("anthropic")).toBe(false);
  });

  it("finds the one OAuth row among many API-key rows", () => {
    writeStore({
      "anthropic:a": { type: "api-key", provider: "anthropic" },
      "anthropic:b": { type: "api-key", provider: "anthropic" },
      "anthropic:c": { type: "oauth", provider: "anthropic" },
    });
    expect(isSubscriptionServed("anthropic")).toBe(true);
  });

  it("normalises the credential's own fields (case and space)", () => {
    writeStore({ "anthropic:x": { type: " OAuth ", provider: " Anthropic " } });
    expect(isSubscriptionServed("anthropic")).toBe(true);
  });

  it("is unaffected by availability: a disabled or cooled account still proves the subscription", () => {
    // Availability is a separate axis. The instance HAS the plan even while the
    // account is switched off or cooling down.
    writeStore({
      "anthropic:default": {
        type: "oauth",
        provider: "anthropic",
        disabled: true,
        cooldownUntil: "2099-01-01T00:00:00.000Z",
      },
    });
    expect(isSubscriptionServed("anthropic")).toBe(true);
  });
});

describe("an unusable store leaves the provider unclassified", () => {
  it.each([
    ["a missing file", () => undefined],
    ["invalid JSON", () => fs.writeFileSync(storePath, "{not json", "utf-8")],
    ["no profiles key", () => fs.writeFileSync(storePath, JSON.stringify({}), "utf-8")],
    [
      "a non-object profiles value",
      () => fs.writeFileSync(storePath, JSON.stringify({ profiles: [] }), "utf-8"),
    ],
    ["a null credential", () => writeStore({ "anthropic:default": null })],
    ["a scalar credential", () => writeStore({ "anthropic:default": "oauth" })],
  ])("returns false (never throws) for %s", (_label, prepare) => {
    prepare();
    expect(() => isSubscriptionServed("anthropic")).not.toThrow();
    expect(isSubscriptionServed("anthropic")).toBe(false);
  });

  it("CONTROL: the same harness reads a store that IS there", () => {
    // Without this every case above could pass because the mocked path points
    // somewhere nothing is ever written -- an unreadable store and a store with
    // no matching row are the same answer, so the negatives prove nothing on
    // their own.
    writeStore({ "anthropic:default": { type: "oauth", provider: "anthropic" } });
    expect(isSubscriptionServed("anthropic")).toBe(true);
  });
});
