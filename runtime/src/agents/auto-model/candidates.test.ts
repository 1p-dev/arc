import { describe, expect, it } from "vitest";
import type { AccountKind } from "../../canon/account-kind.js";
import type { AutoModelRow } from "../../catalog/curated-models.js";
import { autoModelChoices } from "./candidates.js";

/**
 * Auto lists each model once, by its catalogue family, whichever accounts serve
 * it, and keeps the rows in routing's own provider order (the caller passes
 * the providers in it), so the first row is the one a win pins.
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
            // One family, one reference: the maker's own row, as index.jsonc names it.
            reference: family === "opus" ? "anthropic/opus-5.5" : `${provider}/${id}`,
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

function choose(params: { providers: string[]; ignored?: string[]; notRoutable?: string[] }) {
  const notRoutable = new Set(params.notRoutable ?? []);
  return autoModelChoices({
    providers: params.providers,
    ignored: new Set(params.ignored ?? []),
    // The rule's answer, as the router hands it in: here, a row the test names is kept out.
    routable: (row) => !notRoutable.has(`${row.provider}/${row.model}`),
    kindOf: (provider) => kinds[provider],
    rowsOf: (provider) => catalogue[provider] ?? [],
  });
}

describe("autoModelChoices", () => {
  it("lists a model once however many providers serve it", () => {
    const choices = choose({ providers: ["anthropic", "gateway"] });
    expect(choices.map((choice) => choice.key)).toEqual(["opus", "sonnet", "glm"]);
    expect(choices[0].rows.map((r) => r.provider)).toEqual(["anthropic", "gateway"]);
  });

  it("keeps a choice's rows in the providers' order, routing's own, so the first row is routing's", () => {
    expect(choose({ providers: ["anthropic", "gateway"] }).find((choice) => choice.key === "opus")?.rows).toEqual([
      { provider: "anthropic", id: "opus-5.5", kind: "subscription" },
      { provider: "gateway", id: "anthropic/opus-5.5", kind: "api" },
    ]);
    expect(
      choose({ providers: ["gateway", "anthropic"] }).find((choice) => choice.key === "opus")?.rows[0].provider,
    ).toBe("gateway");
  });

  it("never offers a model the operator keeps out of automatic use, on that provider only", () => {
    const opus = choose({ providers: ["anthropic", "gateway"], notRoutable: ["anthropic/opus-5.5"] }).find(
      (choice) => choice.key === "opus",
    );
    expect(opus?.rows.map((row) => row.provider)).toEqual(["gateway"]);
    const gone = choose({ providers: ["anthropic"], notRoutable: ["anthropic/opus-5.5"] });
    expect(gone.map((choice) => choice.key)).toEqual(["sonnet"]);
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

  it("dates a model by its earliest row, when the catalogue dates any", () => {
    const dated = autoModelChoices({
      providers: ["anthropic", "gateway"],
      ignored: new Set(),
      kindOf: (provider) => kinds[provider],
      rowsOf: (provider) =>
        (catalogue[provider] ?? []).map((entry) =>
          entry.id.includes("opus")
            ? { ...entry, releasedAt: entry.provider === "gateway" ? "2026-09-25" : "2026-09-22" }
            : entry,
        ),
    });
    expect(dated.find((choice) => choice.key === "opus")?.releasedAt).toBe("2026-09-22");
    expect(dated.find((choice) => choice.key === "sonnet")).not.toHaveProperty("releasedAt");
  });

  it("keys a row with no family by its provider and id", () => {
    expect(choose({ providers: ["local"] }).map((choice) => choice.key)).toEqual(["local/my-model"]);
  });

  it("is empty when no connected provider has an eligible row", () => {
    expect(choose({ providers: ["nobody"] })).toEqual([]);
  });

  it("still narrows when Auto pick entries carry migrated @<viaProfileId> suffixes", () => {
    const choices = autoModelChoices({
      providers: ["anthropic", "gateway"],
      ignored: new Set(),
      only: new Set(["anthropic/opus-5.5@anthropic:via:cliproxy:a1"]),
      kindOf: (provider) => kinds[provider],
      rowsOf: (provider) => catalogue[provider] ?? [],
    });
    expect(choices.map((choice) => choice.key)).toEqual(["opus"]);
    expect(choices[0].rows.map((r) => r.provider)).toEqual(["anthropic"]);
  });
});
