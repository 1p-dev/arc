import { describe, expect, it } from "vitest";
import type { AccountKind } from "../../canon/account-kind.js";
import type { AutoModelRow } from "../../catalog/curated-models.js";
import { autoModelChoices } from "./candidates.js";

/**
 * Auto lists each model once, by its catalogue family, whichever accounts serve
 * it, and keeps the rows in the order the chat would take them: the operator's
 * provider order, then an account that costs nothing per token, then the order
 * the providers were connected in. The first row is the one a win pins.
 */

function row(
  provider: string,
  id: string,
  family: string | undefined,
  extra: Partial<AutoModelRow> = {},
): AutoModelRow {
  return {
    provider,
    id,
    name: `${id} on ${provider}`,
    ...(family ? { family } : {}),
    vision: true,
    effort: { levels: ["low", "medium", "high"], native: "medium", default: "high" },
    grades: {
      global: family
        ? {
            family,
            name: family.toUpperCase(),
            overall: 8,
            evidence: { overall: "independent" },
            reference: `${provider}/${id}`,
          }
        : null,
      provider: null,
    },
    ...extra,
  };
}

const catalogue: Record<string, AutoModelRow[]> = {
  anthropic: [
    row("anthropic", "opus-5.5", "opus", { tagline: "The maker's own words." }),
    row("anthropic", "sonnet-5.5", "sonnet"),
  ],
  gateway: [
    row("gateway", "anthropic/opus-5.5", "opus", { tagline: "A reseller's words." }),
    row("gateway", "glm-5.3", "glm"),
  ],
  local: [row("local", "my-model", undefined)],
};

const kinds: Record<string, AccountKind> = { anthropic: "subscription", gateway: "api", local: "api" };

function choose(params: { providers: string[]; providerOrder?: string[]; ignored?: string[] }) {
  return autoModelChoices({
    providers: params.providers,
    ...(params.providerOrder ? { providerOrder: params.providerOrder } : {}),
    ignored: new Set(params.ignored ?? []),
    kindOf: (provider) => kinds[provider],
    rowsOf: (provider) => catalogue[provider] ?? [],
  });
}

describe("autoModelChoices", () => {
  it("lists a model once however many providers serve it", () => {
    const choices = choose({ providers: ["gateway", "anthropic"] });
    expect(choices.map((choice) => choice.key)).toEqual(["opus", "sonnet", "glm"]);
    expect(choices[0].rows.map((r) => r.provider)).toEqual(["anthropic", "gateway"]);
  });

  it("puts a plan account ahead of a per-token one when the operator set no order", () => {
    const opus = choose({ providers: ["gateway", "anthropic"] }).find((choice) => choice.key === "opus");
    expect(opus?.rows[0]).toEqual({ provider: "anthropic", id: "opus-5.5", kind: "subscription" });
  });

  it("follows the operator's provider order before the account kind", () => {
    const opus = choose({ providers: ["anthropic", "gateway"], providerOrder: ["gateway"] }).find(
      (choice) => choice.key === "opus",
    );
    expect(opus?.rows[0].provider).toBe("gateway");
  });

  it("leaves out a model the operator ignored, on that provider only", () => {
    const opus = choose({ providers: ["anthropic", "gateway"], ignored: ["anthropic/opus-5.5"] }).find(
      (choice) => choice.key === "opus",
    );
    expect(opus?.rows.map((r) => r.provider)).toEqual(["gateway"]);
  });

  it("offers only an Auto pick's listed rows when it lists any", () => {
    const choices = autoModelChoices({
      providers: ["anthropic", "gateway"],
      ignored: new Set(),
      only: new Set(["gateway/glm-5.3", "anthropic/opus-5.5"]),
      kindOf: (provider) => kinds[provider],
      rowsOf: (provider) => catalogue[provider] ?? [],
    });
    expect(choices.map((choice) => choice.key)).toEqual(["opus", "glm"]);
    expect(choices[0].rows.map((r) => r.provider)).toEqual(["anthropic"]);
  });

  it("takes the family's name and the maker's own tagline", () => {
    const opus = choose({ providers: ["gateway", "anthropic"] }).find((choice) => choice.key === "opus");
    expect(opus?.name).toBe("OPUS");
    expect(opus?.tagline).toBe("The maker's own words.");
  });

  it("keys a row with no family by its provider and id", () => {
    expect(choose({ providers: ["local"] }).map((choice) => choice.key)).toEqual(["local/my-model"]);
  });

  it("is empty when no connected provider has an eligible row", () => {
    expect(choose({ providers: ["nobody"] })).toEqual([]);
  });
});
