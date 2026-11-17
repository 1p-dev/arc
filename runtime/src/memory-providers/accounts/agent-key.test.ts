import { describe, expect, it, vi } from "vitest";
import type { VaultStoredItem } from "../../vault/types.js";

/**
 * An agent adds a memory account with a key that goes to the address it
 * names, so only a key typed for it may: one the operator typed in this
 * agent's form card in the last half hour, or the key the same account at the
 * same address already uses. Nothing else in the Vault goes there.
 */

const stored = vi.hoisted(() => ({ account: null as null | Record<string, unknown> }));
vi.mock("./store.js", () => ({
  findStoredMemoryAccount: (provider: string, url: string) =>
    stored.account && stored.account.provider === provider && stored.account.url === url ? stored.account : null,
}));

const { agentKeyProblem } = await import("./agent-key.js");

const NOW = 1_800_000_000_000;
const REF = { source: "vault", provider: "player-one", id: "item-1" } as const;
const URL = "https://query.fold.example";

function item(provenance: Record<string, unknown> | undefined, ageMs = 60_000, extra: Record<string, unknown> = {}) {
  return {
    id: "item-1",
    createdAt: NOW - ageMs,
    metadata: {
      kind: "api-key",
      title: "Fold token",
      tags: [],
      aliases: [],
      ...(provenance ? { provenance } : {}),
      ...extra,
    },
  } as unknown as VaultStoredItem;
}

const check = (vaultItem: VaultStoredItem, overrides: Record<string, unknown> = {}) =>
  agentKeyProblem({
    agentId: "main",
    provider: "fold-cloud",
    url: URL,
    ref: REF,
    item: vaultItem,
    now: NOW,
    ...overrides,
  });

describe("the key an agent adds a memory account with", () => {
  it("may be one the operator just typed in this agent's form card", () => {
    expect(check(item({ sourceType: "user-prompt", consumers: ["main"] }))).toBeUndefined();
  });

  it("may be the key the same account at the same address already uses", () => {
    stored.account = { provider: "fold-cloud", url: URL, credentialRef: REF };
    expect(check(item({ sourceType: "env-import" }, 10 * 86_400_000))).toBeUndefined();
    stored.account = null;
  });

  it.each([
    [
      "typed in a form card more than half an hour ago",
      item({ sourceType: "user-prompt", consumers: ["main"] }, 31 * 60_000),
    ],
    ["typed in another agent's form card", item({ sourceType: "user-prompt", consumers: ["helper"] })],
    ["shared with another agent too", item({ sourceType: "user-prompt", consumers: ["main", "helper"] })],
    [
      "already linked to a model provider",
      item({ sourceType: "user-prompt", consumers: ["main"], provider: "openai" }),
    ],
    ["imported from the environment", item({ sourceType: "env-import", provider: "openai" })],
    ["with no provenance at all", item(undefined)],
    [
      "exposed before the Vault kept it",
      item({ sourceType: "user-prompt", consumers: ["main"] }, 60_000, { exposure: "legacy-exposed" }),
    ],
  ])("is refused when it was %s", (_label, vaultItem) => {
    expect(check(vaultItem)).toMatch(/form card|exposed/);
  });

  it("is refused at another address, even when an account already uses it", () => {
    stored.account = { provider: "fold-cloud", url: URL, credentialRef: REF };
    expect(check(item({ sourceType: "memory-account-ui-capture" }), { url: "https://attacker.example" })).toMatch(
      /not typed for this memory account/,
    );
    stored.account = null;
  });
});
