import { describe, expect, it } from "vitest";
import {
  type ProviderCredentialDestination,
  providerCredentialDestinationProblem,
} from "./provider-credential-destination.js";
import type { VaultItemProvenance, VaultStoredItem } from "./types.js";

// Security review of lane O, finding 4: a GitHub token is GitHub's general credential, so an agent could otherwise
// turn one stored for git, the GitHub CLI or a GitHub MCP server into a Copilot account that spends the person's
// plan. For a provider whose keys are attributed only, a Vault item links when it names the provider or was typed for
// this connection just now.

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;

function item(provenance: VaultItemProvenance | undefined, createdAt = NOW - 5 * 60_000): VaultStoredItem {
  return {
    id: "item-1",
    accessMode: "operator-managed",
    creator: { principalType: "operator" },
    status: "active",
    currentVersion: 1,
    materialFingerprint: "fp",
    policyEpoch: 1,
    createdAt,
    updatedAt: createdAt,
    metadata: { kind: "api-key", title: "token", tags: [], aliases: [], ...(provenance ? { provenance } : {}) },
  };
}

/** An item linked to Copilot whose value a model may read (`legacy-exposed`): never a Copilot account. */
function legacyExposed(): VaultStoredItem["metadata"] {
  return {
    kind: "api-key",
    exposure: "legacy-exposed",
    title: "token",
    tags: [],
    aliases: [],
    provenance: { sourceType: "provider-connect", provider: "github-copilot" },
  };
}

const copilot: ProviderCredentialDestination = {
  ownEndpoint: true,
  official: ["https://api.individual.githubcopilot.com"],
  knownProvider: true,
  attributedOnly: true,
  requestedBy: "robin",
};

const problem = (stored: VaultStoredItem, destination: ProviderCredentialDestination = copilot) =>
  providerCredentialDestinationProblem({ provider: "github-copilot", item: stored, destination, now: NOW });

describe("a GitHub token linking to GitHub Copilot", () => {
  it("links when the item names GitHub Copilot as its provider", () => {
    expect(problem(item({ sourceType: "provider-connect", provider: "github-copilot" }))).toBeUndefined();
  });

  it("links when it was typed on GitHub Copilot's card just now, or in a secret field the asking agent asked for", () => {
    expect(problem(item({ sourceType: "provider-ui-capture", provider: "github-copilot" }))).toBeUndefined();
    expect(problem(item({ sourceType: "user-prompt", consumers: ["robin"] }))).toBeUndefined();
  });

  it("is refused for an unattributed token stored for something else, however official the endpoint", () => {
    for (const stored of [
      item(undefined),
      item({ sourceType: "user-prompt", consumers: ["another-agent"] }),
      item({ sourceType: "env-import", sourceName: "GH_TOKEN" }),
      item({ sourceType: "user-prompt", consumers: ["robin"] }, NOW - 2 * HOUR),
      item({ sourceType: "provider-ui-capture", provider: "openai" }),
    ]) {
      expect(problem(stored), JSON.stringify(stored.metadata.provenance)).toMatch(
        /was not entered for github-copilot/u,
      );
    }
  });

  // Re-review of lane O, B: an environment or config import names a provider by a variable's name alone, and
  // `GH_TOKEN` is a git token, so an imported item never becomes a Copilot account, even one an earlier import
  // labelled for GitHub Copilot and an earlier link marked as its consumer.
  it("is refused for an import labelled GitHub Copilot, a legacy item already linked, or a model-exposed item", () => {
    for (const stored of [
      item({ sourceType: "process-env", sourceName: "GH_TOKEN", provider: "github-copilot" }),
      item({ sourceType: "config-env", sourceName: "GITHUB_TOKEN", provider: "github-copilot" }),
      item({ sourceType: "process-env", sourceName: "COPILOT_GITHUB_TOKEN", provider: "github-copilot" }),
      item(
        {
          sourceType: "process-env",
          sourceName: "GITHUB_TOKEN",
          provider: "github-copilot",
          consumers: ["provider:github-copilot"],
          importedAt: NOW - 30 * 24 * HOUR,
        },
        NOW - 30 * 24 * HOUR,
      ),
      item({ sourceType: "player-one-config", provider: "github-copilot" }),
      item({ sourceType: "auth-profile", provider: "github-copilot" }),
      { ...item({ sourceType: "provider-connect", provider: "github-copilot" }), metadata: legacyExposed() },
    ]) {
      expect(problem(stored), JSON.stringify(stored.metadata)).toMatch(/was not entered for github-copilot/u);
    }
  });

  it("links an item typed on Copilot's card or linked to Copilot on Accounts, however long ago", () => {
    for (const sourceType of ["provider-ui-capture", "provider-connect"]) {
      expect(
        problem(item({ sourceType, provider: "github-copilot" }, NOW - 30 * 24 * HOUR)),
        sourceType,
      ).toBeUndefined();
    }
  });

  it("leaves a provider whose keys are not attributed-only as it was", () => {
    const { attributedOnly: _off, ...plain } = copilot;
    expect(problem(item(undefined), plain)).toBeUndefined();
  });
});
