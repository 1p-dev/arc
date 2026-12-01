import type { Provider } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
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
// WHICH rows carry it is an operator decision recorded on the rows themselves,
// with the reason beside each (models/anthropic.jsonc): off for a model that
// rejects client-side tool_reference blocks, and off for every Vertex and
// Bedrock row -- server-side tool search on Bedrock is InvokeModel-only and our
// Bedrock path is Converse. This suite pins what must hold whatever the roster
// is: the flag rides only direct anthropic-messages rows, and it reaches
// dispatch unchanged, on exactly the rows that carry it.

const ALL_ROWS: CuratedModel[] = Object.values(CURATED).flat();

function flaggedRows(): CuratedModel[] {
  return ALL_ROWS.filter((m) => m.compat?.supportsDeferredToolUniverse === true);
}

describe("compat.supportsDeferredToolUniverse on the curated rows", () => {
  it("is carried by at least one row", () => {
    expect(flaggedRows().length).toBeGreaterThan(0);
  });

  it("rides only direct anthropic-messages rows or routers inheriting from anthropic, never Vertex or Bedrock", () => {
    for (const row of flaggedRows()) {
      const isDirectAnthropic = row.provider === "anthropic";
      const inheritsFromAnthropic = row.inheritsFrom?.startsWith("anthropic/") === true;
      expect(isDirectAnthropic || inheritsFromAnthropic, `${row.provider}/${row.id}`).toBe(true);
      expect(row.api, `${row.provider}/${row.id}`).toBe("anthropic-messages");
    }
  });

  it("leaves every other curated row's compat without it, and a tool-search row's compat exactly as authored", () => {
    for (const row of ALL_ROWS.filter((m) => m.compat?.supportsDeferredToolUniverse !== true)) {
      expect(toModelDefinition(row).compat?.supportsDeferredToolUniverse, `${row.provider}/${row.id}`).toBeUndefined();
    }
    // A row with OpenAI's tool search keeps exactly its own flag and gains nothing.
    const toolSearch = realCatalogue.where(
      "a tool-using row with OpenAI tool search",
      (row) => row.compat?.supportsToolSearch === true && row.capabilities?.["tool-use"] !== "unsupported",
    );
    expect(toModelDefinition(toolSearch.row).compat).toStrictEqual(toolSearch.row.compat);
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
    expect(forwarded.toSorted()).toEqual(
      flaggedRows()
        .filter((row) => row.provider === "anthropic" && row.api !== undefined && row.cost !== undefined)
        .map((row) => row.id)
        .toSorted(),
    );
    // No other provider's dispatch rows pick it up through the shared builder
    // unless the catalogue row itself explicitly inherits from anthropic/*.
    for (const [providerId, config] of providers) {
      if (providerId === "anthropic") {
        continue;
      }
      const allowedInherited = new Set(
        flaggedRows()
          .filter((row) => row.provider === providerId && row.inheritsFrom?.startsWith("anthropic/"))
          .map((row) => row.id),
      );
      for (const m of config.models ?? []) {
        if (allowedInherited.has(m.id)) {
          expect(m.compat?.supportsDeferredToolUniverse, `${providerId}/${m.id}`).toBe(true);
        } else {
          expect(m.compat?.supportsDeferredToolUniverse, `${providerId}/${m.id}`).toBeUndefined();
        }
      }
    }
  });
});
