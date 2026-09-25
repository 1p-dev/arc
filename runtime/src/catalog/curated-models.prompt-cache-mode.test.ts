import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import {
  CURATED,
  type CuratedModel,
  curatedSupportsExplicitPromptCacheMode,
  toModelDefinition,
} from "./curated-models.js";

// compat.supportsExplicitPromptCacheMode says a model takes OpenAI's current
// prompt-cache fields: `prompt_cache_options` and explicit
// `prompt_cache_breakpoint` markers (#849). The Responses WebSocket stream reads
// it through curated-models.ts instead of a model-id version check, and pi-ai's
// own Responses adapter reads it from Model.compat, so a row that loses it
// silently falls back to automatic caching on both paths.

const ALL_ROWS: CuratedModel[] = Object.values(CURATED).flat();

describe("compat.supportsExplicitPromptCacheMode on the curated rows", () => {
  it("is declared on every OpenAI Responses row, the rows the WebSocket stream serves", () => {
    const responsesRows = realCatalogue
      .all()
      .filter((m) => m.provider === "openai" && m.row.api === "openai-responses");
    expect(responsesRows.length).toBeGreaterThan(0);
    for (const model of responsesRows) {
      expect(curatedSupportsExplicitPromptCacheMode(model.provider, model.id), model.ref).toBe(true);
    }
  });

  it("rides only OpenAI Responses rows", () => {
    for (const row of ALL_ROWS.filter((m) => m.compat?.supportsExplicitPromptCacheMode === true)) {
      expect(row.api, `${row.provider}/${row.id}`).toBe("openai-responses");
    }
  });

  it("reaches dispatch unchanged, so pi-ai's Responses adapter sees it too", () => {
    const flagged = realCatalogue.where(
      "a row with the explicit prompt cache mode",
      (row) => row.compat?.supportsExplicitPromptCacheMode === true,
    );
    expect(toModelDefinition(flagged.row).compat?.supportsExplicitPromptCacheMode).toBe(true);
  });

  it("is false for an id the catalogue does not know", () => {
    expect(curatedSupportsExplicitPromptCacheMode("openai", "not-a-curated-model")).toBe(false);
  });
});
