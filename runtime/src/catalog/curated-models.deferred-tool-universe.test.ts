import type { Provider } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { CURATED, type CuratedModel, toModelDefinition } from "./curated-models.js";
import { registerCuratedProviders } from "./register-curated-providers.js";

// compat.supportsDeferredToolUniverse is the Anthropic-side switch for the
// declared deferred tool universe: the whole permitted tool set declared in
// `tools` from turn one, everything past the kernel marked defer_loading, and
// the array never edited again, so a mid-session tools_load stops re-caching
// the prefix. It is the Anthropic twin of compat.supportsToolSearch on the
// gpt-5.4+ rows, and like that flag it is catalogue-owned: a row without it
// keeps today's grow-the-array path.
//
// The roster below is an operator decision, not a derivation, so it is pinned
// by id. Absent from Haiku 4.5 (it rejects client-side tool_reference blocks)
// and from every Vertex and Bedrock row -- server-side tool search on Bedrock
// is InvokeModel-only and our Bedrock path is Converse, so the second test
// pins the flag to provider "anthropic" on api "anthropic-messages" and a
// Vertex or Bedrock row added later cannot quietly inherit it.
const FLAGGED_IDS = ["claude-opus-5", "claude-opus-4-8", "claude-fable-5-1", "claude-sonnet-5"] as const;

const ALL_ROWS: CuratedModel[] = Object.values(CURATED).flat();

function flaggedRows(): CuratedModel[] {
  return ALL_ROWS.filter((m) => m.compat?.supportsDeferredToolUniverse === true);
}

describe("compat.supportsDeferredToolUniverse on the curated rows", () => {
  it("is set on exactly the four operator-approved Anthropic rows", () => {
    expect(
      flaggedRows()
        .map((m) => `${m.provider}/${m.id}`)
        .toSorted(),
    ).toEqual(FLAGGED_IDS.map((id) => `anthropic/${id}`).toSorted());
  });

  it("rides only direct anthropic-messages rows, never Vertex or Bedrock", () => {
    for (const row of flaggedRows()) {
      expect(row.provider, row.id).toBe("anthropic");
      expect(row.api, row.id).toBe("anthropic-messages");
    }
  });

  it("leaves every other curated row's compat exactly as it was", () => {
    const unflagged = ALL_ROWS.filter((m) => !(FLAGGED_IDS as readonly string[]).includes(m.id));
    expect(unflagged.length).toBeGreaterThan(0);
    for (const row of unflagged) {
      expect(row.compat?.supportsDeferredToolUniverse, `${row.provider}/${row.id}`).toBeUndefined();
    }
    // The two rows the roster deliberately excludes, named so a change to
    // either is a deliberate edit rather than a silent one. Haiku carries no
    // compat at all; Terra keeps its OpenAI flag and gains nothing.
    const haiku = CURATED.anthropic.find((m) => m.id === "claude-haiku-4-5-20251001");
    expect(toModelDefinition(haiku!).compat).toBeUndefined();
    const terra = CURATED.openai.find((m) => m.id === "gpt-5.6-terra");
    expect(toModelDefinition(terra!).compat).toStrictEqual({ supportsToolSearch: true });
  });

  it("forwards onto the registered dispatch rows, and only the flagged ones", () => {
    type RegisteredConfig = {
      models?: Array<{ id: string; compat?: { supportsDeferredToolUniverse?: boolean } }>;
    };
    const providers = new Map<string, RegisteredConfig>();
    registerCuratedProviders({
      registerProvider(nameOrProvider: string | Provider, config?: unknown) {
        if (typeof nameOrProvider === "string") {
          providers.set(nameOrProvider, config as RegisteredConfig);
        }
      },
    });
    const anthropic = providers.get("anthropic")?.models ?? [];
    expect(anthropic.length).toBeGreaterThan(0);
    const forwarded = anthropic.filter((m) => m.compat?.supportsDeferredToolUniverse === true).map((m) => m.id);
    expect(forwarded.toSorted()).toEqual(FLAGGED_IDS.toSorted());
    // No other provider's dispatch rows pick it up through the shared builder.
    for (const [providerId, config] of providers) {
      if (providerId === "anthropic") {
        continue;
      }
      for (const m of config.models ?? []) {
        expect(m.compat?.supportsDeferredToolUniverse, `${providerId}/${m.id}`).toBeUndefined();
      }
    }
  });
});
