import { afterEach, describe, expect, it } from "vitest";
import { isDisabledModel, listSupersededModels } from "../../catalog/curated-models.js";
import { isRemovedModel } from "../../catalog/removed-models.js";
import type { VirtualAccountCredential } from "../auth-profiles/types.js";
import {
  clearDiscoveredModelMetadata,
  isRetiredCatalogueModel,
  resolveCuratedMakerRow,
} from "./discovered-model-metadata.js";
import { synthesizeVirtualAccountProviderModels } from "./virtual-account-models.js";

// A router account lists only models Arc's catalogue holds as current rows: an id the catalogue superseded, removed
// or paused never becomes a model row, whatever the router lists (CLIProxyAPI's built-in Claude list still carries
// Opus 4 to 4.8 and the old Sonnets).

/** CLIProxyAPI's `/v0/management/auth-files/models` for a Claude sign-in (17 Dec 2026), plus one unknown id. */
const CPA_CLAUDE_LIST = [
  "claude-opus-4",
  "claude-opus-4-1",
  "claude-opus-4-5",
  "claude-opus-4-6",
  "claude-opus-4-7",
  "claude-opus-4-8",
  "claude-opus-5-5",
  "claude-sonnet-4",
  "claude-sonnet-4-5",
  "claude-sonnet-4-6",
  "claude-sonnet-5-5",
  "claude-haiku-4-5-20251001",
  "claude-haiku-5-5",
  "claude-router-only-preview",
];

function claudeAccount(servedModels: string[]): VirtualAccountCredential {
  const account: VirtualAccountCredential = {
    type: "api_key",
    provider: "anthropic",
    key: "router-key", // secret-scan-ok: inert fixture
    accountKind: "subscription",
    servedModels,
    servedKinds: ["chat"],
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix: "a1",
      ref: "ref-a1",
      label: "CLIProxyAPI",
    },
  };
  return account;
}

afterEach(() => {
  clearDiscoveredModelMetadata();
});

describe("isRetiredCatalogueModel", () => {
  it("treats superseded Claude ids as retired, on the maker and on a router's own provider", () => {
    for (const id of ["claude-opus-4", "claude-opus-4-5", "claude-opus-4-7", "claude-opus-4-8", "claude-sonnet-4-5"]) {
      expect(isRetiredCatalogueModel("anthropic", id), id).toBe(true);
      expect(isRetiredCatalogueModel("google-antigravity", id), `antigravity ${id}`).toBe(true);
      expect(isRetiredCatalogueModel("cliproxy", id), `cliproxy ${id}`).toBe(true);
    }
  });

  it("reads through router spellings: suffixes, dotted ids, a dated snapshot and a qualified ref", () => {
    expect(isRetiredCatalogueModel("google-antigravity", "claude-opus-4-7-thinking")).toBe(true);
    expect(isRetiredCatalogueModel("google-antigravity", "claude-sonnet-4-5-high")).toBe(true);
    expect(isRetiredCatalogueModel("cliproxy", "claude-opus-4-7(high)")).toBe(true);
    expect(isRetiredCatalogueModel("cliproxy", "claude-opus-4.5")).toBe(true);
    expect(isRetiredCatalogueModel("anthropic", "claude-opus-4-1-20250805")).toBe(true);
    expect(isRetiredCatalogueModel("cliproxy", "anthropic/claude-opus-4-7")).toBe(true);
  });

  it("treats a paused (disabled) row as retired", () => {
    expect(isDisabledModel("anthropic/claude-sonnet-4-6")).toBe(true);
    expect(isRetiredCatalogueModel("anthropic", "claude-sonnet-4-6")).toBe(true);
  });

  it("treats a removed entry as retired on its own provider only", () => {
    expect(isRemovedModel("openai-codex/gpt-5.3-codex")).toBe(true);
    expect(isRetiredCatalogueModel("openai-codex", "gpt-5.3-codex")).toBe(true);
  });

  it("keeps current rows, manual-only ones included, and ids the catalogue has never heard of", () => {
    // Opus 4.6 is a current (manual-only, legacy) row: catalogued, so not retired.
    expect(isRetiredCatalogueModel("anthropic", "claude-opus-4-6")).toBe(false);
    expect(isRetiredCatalogueModel("anthropic", "claude-opus-5-5")).toBe(false);
    expect(isRetiredCatalogueModel("google-antigravity", "claude-opus-5-5-high")).toBe(false);
    expect(isRetiredCatalogueModel("anthropic", "claude-router-only-preview")).toBe(false);
    expect(isRetiredCatalogueModel("cliproxy", "some-new-upstream-model")).toBe(false);
    expect(isRetiredCatalogueModel("", "claude-opus-4-7")).toBe(false);
    expect(isRetiredCatalogueModel("anthropic", "  ")).toBe(false);
  });

  it("agrees with every superseded key in the catalogue that names no current row on its maker", () => {
    const superseded = listSupersededModels();
    expect(superseded.length).toBeGreaterThan(0);
    let checked = 0;
    for (const { provider, id } of superseded) {
      // `anthropic-vertex/claude-fable-5-1` is superseded on Vertex, but a router serving it serves Anthropic's
      // current Fable 5.1 row: catalogued, so listed.
      const current = resolveCuratedMakerRow(provider, id);
      expect(isRetiredCatalogueModel(provider, id), `${provider}/${id}`).toBe(current === undefined);
      checked += current === undefined ? 1 : 0;
    }
    expect(checked).toBeGreaterThan(10);
  });
});

describe("router account model rows", () => {
  it("lists the catalogued and unknown ids of CLIProxyAPI's Claude list, and none it retired", () => {
    const rows = synthesizeVirtualAccountProviderModels({
      provider: "anthropic",
      accounts: [claudeAccount(CPA_CLAUDE_LIST)],
    });
    const ids = rows.map((row) => row.definition.id);
    expect(ids).toEqual([
      "claude-opus-4-6",
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
      "claude-router-only-preview",
    ]);
    // Catalogued rows carry their catalogue identity; the unknown id carries none, so it lists as unknown.
    const byId = new Map(rows.map((row) => [row.definition.id, row]));
    expect(byId.get("claude-opus-5-5")?.canonicalRef).toBe("anthropic/claude-opus-5-5");
    expect(byId.get("claude-opus-4-6")?.manualOnly).toBe(true);
    expect(byId.get("claude-router-only-preview")?.canonicalRef).toBeUndefined();
    expect(byId.get("claude-router-only-preview")?.capabilities).toBeUndefined();
  });
});
