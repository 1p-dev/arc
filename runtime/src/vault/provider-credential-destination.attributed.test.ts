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

  it("leaves a provider whose keys are not attributed-only as it was", () => {
    const { attributedOnly: _off, ...plain } = copilot;
    expect(problem(item(undefined), plain)).toBeUndefined();
  });
});
