import { afterEach, describe, expect, it } from "vitest";
import { isDisabledModel, listSupersededModels } from "../../catalog/curated-models.js";
import { isRemovedModel } from "../../catalog/removed-models.js";
import type { VirtualAccountCredential } from "../auth-profiles/types.js";
import {
  clearDiscoveredModelMetadata,
  isCataloguedRouterModel,
  isRetiredCatalogueModel,
} from "./discovered-model-metadata.js";
import { synthesizeVirtualAccountProviderModels } from "./virtual-account-models.js";

// Router lists show only models Arc's catalogue holds as current rows: an id the catalogue superseded, removed or
// paused is left out of what is listed and counted, whatever the router lists (CLIProxyAPI's built-in Claude list
// still carries Opus 4 to 4.8 and the old Sonnets). Display only: every id still registers, so pins resolve as before.

/** CLIProxyAPI's `/v0/management/auth-files/models` for a Claude sign-in (17 Dec 2026), plus one unknown id. */
const CPA_CLAUDE_LIST = [
  "claude-opus-4",
  "claude-opus-4-1",
  "claude-opus-4-5",
  "claude-opus-4-6",
  "claude-opus-4-7",
  "claude-opus-4-8",
  "claude-opus-5-5",
  "claude-opus-5-6",
  "claude-sonnet-4",
  "claude-sonnet-4-5",
  "claude-sonnet-4-6",
  "claude-sonnet-5-5",
  "claude-sonnet-5-6",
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
    for (const id of [
      "claude-opus-4",
      "claude-opus-4-5",
      "claude-opus-4-6",
      "claude-opus-4-7",
      "claude-opus-4-8",
      "claude-sonnet-4-5",
      "claude-3-5-haiku",
    ]) {
      expect(isRetiredCatalogueModel("anthropic", id), id).toBe(true);
      expect(isRetiredCatalogueModel("google-antigravity", id), `antigravity ${id}`).toBe(true);
      expect(isRetiredCatalogueModel("cliproxy", id), `cliproxy ${id}`).toBe(true);
    }
  });

  it("reads through router spellings: suffixes, dotted ids, a dated snapshot and a qualified ref", () => {
    expect(isRetiredCatalogueModel("google-antigravity", "claude-opus-4-7-thinking")).toBe(true);
    expect(isRetiredCatalogueModel("google-antigravity", "claude-opus-4-7-high-thinking")).toBe(true);
    expect(isRetiredCatalogueModel("google-antigravity", "claude-sonnet-4-5-high")).toBe(true);
    expect(isRetiredCatalogueModel("cliproxy", "claude-opus-4-7(high)")).toBe(true);
    expect(isRetiredCatalogueModel("cliproxy", "claude-opus-4.5")).toBe(true);
    expect(isRetiredCatalogueModel("cliproxy", "claude-opus-4.5-20251101")).toBe(true);
    expect(isRetiredCatalogueModel("cliproxy", "claude-opus-4.6")).toBe(true);
    expect(isRetiredCatalogueModel("google-antigravity", "claude-opus-4-6-thinking")).toBe(true);
    expect(isRetiredCatalogueModel("anthropic", "claude-3-5-haiku-20241022")).toBe(true);
    expect(isRetiredCatalogueModel("anthropic", "claude-opus-4-1-20250805")).toBe(true);
    expect(isRetiredCatalogueModel("cliproxy", "anthropic/claude-opus-4-7")).toBe(true);
  });

  it("classifies the seven older Claude router ids against the shipped catalogue", () => {
    for (const id of [
      "claude-3-5-haiku-20241022",
      "claude-haiku-4-5-20251001",
      "claude-sonnet-4-20250514",
      "claude-sonnet-4-5-20250929",
      "claude-sonnet-4-6",
      "claude-sonnet-5",
    ]) {
      expect(isRetiredCatalogueModel("cliproxy", id), id).toBe(true);
    }
    // Never catalogued: stays unknown rather than retired or catalogued.
    expect(isRetiredCatalogueModel("cliproxy", "claude-3-7-sonnet-20250219")).toBe(false);
    expect(isCataloguedRouterModel("cliproxy", "claude-3-7-sonnet-20250219")).toBe(false);
  });

  it("treats a paused (disabled) row as retired", () => {
    expect(isDisabledModel("anthropic/claude-sonnet-4-6")).toBe(true);
    expect(isRetiredCatalogueModel("anthropic", "claude-sonnet-4-6")).toBe(true);
  });

  it("treats a provider-scoped removed entry as retired on its own provider only", () => {
    expect(isRemovedModel("openai-codex/gpt-5.3-codex")).toBe(true);
    expect(isRetiredCatalogueModel("openai-codex", "gpt-5.3-codex")).toBe(true);
    // openai-codex's removal of GPT-5.3 Codex is scoped to it: it does not leak onto OpenAI or a router.
    expect(isRemovedModel("openai/gpt-5.3-codex")).toBe(false);
    expect(isRetiredCatalogueModel("openai", "gpt-5.3-codex")).toBe(false);
    expect(isRetiredCatalogueModel("cliproxy", "gpt-5.3-codex")).toBe(false);
  });

  it("keeps a dated snapshot of a provider's own current row where a sibling superseded the base", () => {
    // openai.jsonc supersedes gpt-6-astra; openai-codex and github-copilot keep it as a current row.
    expect(isRetiredCatalogueModel("openai-codex", "gpt-6-astra-2026-09-23")).toBe(false);
    expect(isRetiredCatalogueModel("github-copilot", "gpt-6-astra-20260923")).toBe(false);
    expect(isCataloguedRouterModel("openai-codex", "gpt-6-astra-2026-09-23")).toBe(true);
    expect(isCataloguedRouterModel("github-copilot", "gpt-6-astra-20260923")).toBe(true);
    expect(isCataloguedRouterModel("anthropic", "claude-opus-5-6-20261221")).toBe(true);
  });

  it("keeps current rows, manual-only ones included, and ids the catalogue has never heard of", () => {
    // GPT-6.3 Astra is a current (manual-only) row: catalogued, so not retired, on its maker and through a router.
    expect(isRetiredCatalogueModel("openai", "gpt-6.3-astra")).toBe(false);
    expect(isRetiredCatalogueModel("openai-codex", "gpt-6.3-astra")).toBe(false);
    expect(isRetiredCatalogueModel("cliproxy", "gpt-6.3-astra")).toBe(false);
    expect(isRetiredCatalogueModel("anthropic", "claude-opus-5-6")).toBe(false);
    expect(isRetiredCatalogueModel("google-antigravity", "claude-opus-5-6-high")).toBe(false);
    expect(isRetiredCatalogueModel("anthropic", "claude-sonnet-5-6")).toBe(false);
    expect(isRetiredCatalogueModel("google-antigravity", "claude-sonnet-5-6-high")).toBe(false);
    expect(isRetiredCatalogueModel("anthropic", "claude-sonnet-5-5")).toBe(true);
    expect(isRetiredCatalogueModel("google-antigravity", "claude-sonnet-5-5-high")).toBe(true);
    expect(isRetiredCatalogueModel("anthropic", "claude-router-only-preview")).toBe(false);
    expect(isRetiredCatalogueModel("cliproxy", "some-new-upstream-model")).toBe(false);
    expect(isRetiredCatalogueModel("", "claude-opus-4-7")).toBe(false);
    expect(isRetiredCatalogueModel("anthropic", "  ")).toBe(false);
    expect(isCataloguedRouterModel("anthropic", "claude-router-only-preview")).toBe(false);
  });

  it("agrees with every superseded key in the catalogue that names no current row a router could mean", () => {
    const superseded = listSupersededModels();
    expect(superseded.length).toBeGreaterThan(0);
    let checked = 0;
    for (const { provider, id } of superseded) {
      // `anthropic-vertex/claude-fable-5-1` is superseded on Vertex, but a router serving it serves Anthropic's
      // current Fable 5.1 row: catalogued, so listed.
      const current = isCataloguedRouterModel(provider, id);
      expect(isRetiredCatalogueModel(provider, id), `${provider}/${id}`).toBe(!current);
      checked += current ? 0 : 1;
    }
    expect(checked).toBeGreaterThan(10);
  });
});

describe("router account model rows", () => {
  it("still registers every id the router serves, retired ones included, so pins on them resolve as before", () => {
    const rows = synthesizeVirtualAccountProviderModels({
      provider: "anthropic",
      accounts: [claudeAccount(CPA_CLAUDE_LIST)],
    });
    expect(rows.map((row) => row.definition.id)).toEqual(CPA_CLAUDE_LIST);
    const byId = new Map(rows.map((row) => [row.definition.id, row]));
    expect(byId.get("claude-opus-5-6")?.canonicalRef).toBe("anthropic/claude-opus-5-6");
    // Opus 4.6 is superseded since catalogue revision 236: still registered, no longer a manual-only row.
    expect(byId.get("claude-opus-4-6")?.manualOnly).toBeUndefined();
    expect(byId.get("claude-router-only-preview")?.canonicalRef).toBeUndefined();
  });
});
