import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { normalizeProviders, type ProviderConfig } from "./models-config.providers.js";

function buildModel(id: string): NonNullable<ProviderConfig["models"]>[number] {
  return {
    id,
    name: id,
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1,
    maxTokens: 1,
  };
}

function buildProvider(modelIds: string[]): ProviderConfig {
  return {
    baseUrl: "https://example.invalid/v1",
    api: "openai-completions",
    apiKey: "EXAMPLE_KEY", // pragma: allowlist secret
    models: modelIds.map((id) => buildModel(id)),
  };
}

describe("google-antigravity provider normalization", () => {
  // google-antigravity has no catalogue rows: its ids are the operator's own
  // config, written the way the provider serves them (a thinking tier suffix
  // included). Nothing rewrites them (the bare-Pro "-low" table went on
  // 2026-09-24).
  it("leaves google-antigravity model ids exactly as the operator wrote them", () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    const providers = {
      "google-antigravity": buildProvider(["player-one-operator-model", "player-one-operator-model-low"]),
    };

    const normalized = normalizeProviders({ providers, agentDir });

    expect(normalized).toBe(providers);
  });
});

describe("google-vertex provider normalization", () => {
  // google-vertex serves Google's ids, so Google's catalogue spellings apply.
  // The row is found by what it is, never by id.
  const spelled = realCatalogue.where(
    "a google row with an other id",
    (row) => row.provider === "google" && (row.otherIds?.length ?? 0) > 0,
  );
  const otherId = spelled.row.otherIds?.[0] ?? "";

  it("rewrites a Google row's other id to the row id for google-vertex providers", () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    const providers = {
      "google-vertex": buildProvider([otherId, spelled.id]),
      "player-one-operator-proxy": buildProvider([otherId]),
    };

    const normalized = normalizeProviders({ providers, agentDir });

    expect(normalized).not.toBe(providers);
    expect(normalized?.["google-vertex"]?.models.map((model) => model.id)).toEqual([spelled.id, spelled.id]);
    expect(normalized?.["player-one-operator-proxy"]).toBe(providers["player-one-operator-proxy"]);
  });

  it("returns original providers object when no google-vertex IDs need normalization", () => {
    const agentDir = mkdtempSync(join(tmpdir(), "player-one-test-"));
    const providers = { "google-vertex": buildProvider([spelled.id]) };

    const normalized = normalizeProviders({ providers, agentDir });

    expect(normalized).toBe(providers);
  });
});
