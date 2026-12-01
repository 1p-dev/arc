import { describe, expect, it } from "vitest";
import { VaultAccessDeniedError } from "../../vault/service.js";
import type { VaultStoredItem } from "../../vault/types.js";
import { mintedKeyMoveProblem } from "./providers-minted-binding.js";

// review-750 P2-1: a key Arc made for a router never follows the provider row to another address. providers.set and
// providers.connect ask this before they move a row, whoever calls; the answer says how to go on.

function item(id: string, provenance: Record<string, unknown>): VaultStoredItem {
  return {
    id,
    accessMode: "operator-managed",
    creator: { principalType: "operator", principalId: "providers.connect" },
    status: "active",
    currentVersion: 1,
    materialFingerprint: "fp",
    policyEpoch: 1,
    createdAt: 1,
    updatedAt: 1,
    metadata: { kind: "api-key", title: id, tags: [], aliases: [], provenance: provenance as never },
  };
}

const ITEMS: Record<string, VaultStoredItem> = {
  minted: item("minted", {
    sourceType: "router-minted",
    provider: "cliproxy",
    boundEndpoint: "https://router-a.example/v1",
  }),
  typed: item("typed", { sourceType: "provider-ui-capture", provider: "cliproxy" }),
};

const deps = (accounts: Array<{ profileId: string; itemId: string }>) => ({
  accountItems: () => accounts,
  itemOf: async (id: string) => ITEMS[id],
});

describe("mintedKeyMoveProblem", () => {
  it("refuses a move away from the endpoint a key Arc made is bound to, and says how to go on", async () => {
    const problem = await mintedKeyMoveProblem(
      { provider: "cliproxy", nextEndpoint: "https://router-b.example/v1" },
      deps([{ profileId: "cliproxy:default", itemId: "minted" }]),
    );
    expect(problem).toContain("cliproxy:default uses a client key Arc made for https://router-a.example/v1 alone");
    expect(problem).toContain("Disconnect that account first");
    expect(problem).toContain("providers connect_router with the new address");
  });

  it("lets the row stay where the key is bound, in any spelling of it", async () => {
    await expect(
      mintedKeyMoveProblem(
        { provider: "cliproxy", nextEndpoint: "https://ROUTER-A.example/v1/" },
        deps([{ profileId: "cliproxy:default", itemId: "minted" }]),
      ),
    ).resolves.toBeUndefined();
  });

  it("lets a row move when no account holds a key Arc made", async () => {
    await expect(
      mintedKeyMoveProblem(
        { provider: "cliproxy", nextEndpoint: "https://router-b.example/v1" },
        deps([{ profileId: "cliproxy:default", itemId: "typed" }]),
      ),
    ).resolves.toBeUndefined();
  });

  it("leaves out the account the call itself replaces", async () => {
    await expect(
      mintedKeyMoveProblem(
        { provider: "cliproxy", nextEndpoint: "https://router-b.example/v1", exceptProfileId: "cliproxy:default" },
        deps([{ profileId: "cliproxy:default", itemId: "minted" }]),
      ),
    ).resolves.toBeUndefined();
    await expect(
      mintedKeyMoveProblem(
        { provider: "cliproxy", nextEndpoint: "https://router-b.example/v1", exceptProfileId: "cliproxy:second" },
        deps([
          { profileId: "cliproxy:default", itemId: "minted" },
          { profileId: "cliproxy:second", itemId: "typed" },
        ]),
      ),
    ).resolves.toContain("cliproxy:default");
  });

  it("refuses a move to no endpoint at all", async () => {
    await expect(
      mintedKeyMoveProblem(
        { provider: "cliproxy", nextEndpoint: undefined },
        deps([{ profileId: "cliproxy:default", itemId: "minted" }]),
      ),
    ).resolves.toContain("cliproxy:default");
  });

  // review-750 P3-5: a Vault that can't be read refuses the move instead of reading as "no key bound".
  it("throws, refusing the move, when an account's item can't be read (a locked Vault)", async () => {
    const locked = async () => ({
      getManagedItem: async () => {
        throw new Error("Vault is locked");
      },
    });
    await expect(
      mintedKeyMoveProblem(
        { provider: "cliproxy", nextEndpoint: "https://router-b.example/v1" },
        { accountItems: () => [{ profileId: "cliproxy:default", itemId: "minted" }], vault: locked as never },
      ),
    ).rejects.toThrow("Vault is locked");
  });

  it("reads an item the Vault no longer has as no key bound", async () => {
    const gone = async () => ({
      getManagedItem: async () => {
        throw new VaultAccessDeniedError("item_missing");
      },
    });
    await expect(
      mintedKeyMoveProblem(
        { provider: "cliproxy", nextEndpoint: "https://router-b.example/v1" },
        { accountItems: () => [{ profileId: "cliproxy:default", itemId: "gone" }], vault: gone as never },
      ),
    ).resolves.toBeUndefined();
  });
});
