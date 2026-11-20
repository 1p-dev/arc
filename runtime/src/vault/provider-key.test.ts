import { describe, expect, it } from "vitest";
import { accessRequestCanBill, isProviderApiKeyItem } from "./provider-key.js";
import type { VaultItemMetadata } from "./types.js";

type Detectable = Pick<VaultItemMetadata, "kind" | "provenance">;

/** What the Accounts page writes when it adds or links a key (provider-credentials.ts). */
const connectedKey: Detectable = {
  kind: "api-key",
  provenance: {
    sourceType: "provider-connect",
    sourceId: "provider-connect:openai:default",
    provider: "openai",
    consumers: ["provider:openai"],
  },
};

describe("isProviderApiKeyItem", () => {
  it("recognises a key connected on the Accounts page", () => {
    expect(isProviderApiKeyItem(connectedKey)).toBe(true);
  });

  it("recognises an environment-key import and a config value the importer could not name", () => {
    expect(
      isProviderApiKeyItem({
        kind: "api-key",
        provenance: { sourceType: "process-env", provider: "anthropic", consumers: ["provider:anthropic"] },
      }),
    ).toBe(true);
    // Config imports file an unnamed value as secret-text (migration/config.ts).
    expect(
      isProviderApiKeyItem({
        kind: "secret-text",
        provenance: { sourceType: "player-one-config", provider: "zai", consumers: ["agent-x", "provider:zai"] },
      }),
    ).toBe(true);
  });

  it("does not flag Chutes' OAuth client secret, which only refreshes sign-in tokens", () => {
    expect(
      isProviderApiKeyItem({
        kind: "secret-text",
        provenance: { sourceType: "process-env", provider: "chutes-oauth-client", consumers: ["provider:chutes"] },
      }),
    ).toBe(false);
  });

  it("does not flag a key that has no provider binding", () => {
    expect(isProviderApiKeyItem({ kind: "api-key" })).toBe(false);
    expect(isProviderApiKeyItem({ kind: "api-key", provenance: { sourceType: "manual" } })).toBe(false);
  });

  it("does not flag a channel, plugin or usage credential that was imported as a key", () => {
    for (const consumer of ["channel:telegram", "plugin:voice-call", "provider-usage:anthropic"]) {
      expect(
        isProviderApiKeyItem({
          kind: "api-key",
          provenance: { sourceType: "process-env", provider: "telegram", consumers: [consumer] },
        }),
      ).toBe(false);
    }
  });

  it("does not flag a bare provider marker", () => {
    expect(isProviderApiKeyItem({ kind: "api-key", provenance: { sourceType: "x", consumers: ["provider:"] } })).toBe(
      false,
    );
  });

  it("does not flag an OAuth sign-in or a note that carries the provider's marker", () => {
    expect(isProviderApiKeyItem({ ...connectedKey, kind: "oauth-bundle" })).toBe(false);
    expect(isProviderApiKeyItem({ ...connectedKey, kind: "secure-note" })).toBe(false);
    expect(isProviderApiKeyItem({ ...connectedKey, kind: "private-key" })).toBe(false);
  });
});

describe("accessRequestCanBill", () => {
  const agent = { principalType: "agent" } as const;

  it("is true for an allow request that includes use on a provider key", () => {
    expect(accessRequestCanBill({ actions: ["use"], effect: "allow", target: agent }, true)).toBe(true);
    expect(accessRequestCanBill({ actions: ["discover", "use"], effect: "allow", target: agent }, true)).toBe(true);
    // A harness runs commands with the key it reads, so its file can bill too.
    expect(
      accessRequestCanBill({ actions: ["use"], effect: "allow", target: { principalType: "harness" } }, true),
    ).toBe(true);
  });

  it("is false for read or discover alone, even on a provider key", () => {
    expect(accessRequestCanBill({ actions: ["read"], effect: "allow", target: agent }, true)).toBe(false);
    expect(accessRequestCanBill({ actions: ["discover"], effect: "allow", target: agent }, true)).toBe(false);
  });

  it("is false for a block, and for any item that is not a provider key", () => {
    expect(accessRequestCanBill({ actions: ["use"], effect: "deny", target: agent }, true)).toBe(false);
    expect(accessRequestCanBill({ actions: ["use"], effect: "allow", target: agent }, false)).toBe(false);
  });

  it("is false for a flow webhook's use of a provider key: it only checks signatures", () => {
    expect(
      accessRequestCanBill({ actions: ["use"], effect: "allow", target: { principalType: "integration" } }, true),
    ).toBe(false);
  });
});
