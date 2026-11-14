/**
 * The mask's value set: the vault's maskable values and the gateway's own
 * credential environment, nothing short, rebuilt only when the vault changes,
 * and the environment alone (never a failed tool call) when the vault is away.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { MIN_MASKABLE_SECRET_LENGTH } from "../../vault/maskable-values.js";
import { type MaskSecretsVault, maskableSecrets, resetMaskableSecretsForTests } from "./secrets.js";

const stored = (label: string) => `sample-${label}-${"q7Lm".repeat(4)}`;

function fakeVault(items: Array<{ name: string; values: string[] }>) {
  const vault = {
    generation: 1,
    listMaskableSecrets: vi.fn(async () => items),
  };
  return vault satisfies MaskSecretsVault;
}

describe("maskableSecrets", () => {
  beforeEach(() => {
    resetMaskableSecretsForTests();
  });

  it("joins the vault's values and the gateway's credential environment, longest first", async () => {
    const vault = fakeVault([{ name: "Stripe key", values: [stored("stripe")] }]);
    const secrets = await maskableSecrets({
      loadVault: async () => vault,
      env: () => [{ name: "OPENAI_API_KEY", value: `${stored("openai")}-longer` }],
    });
    expect(secrets.map((secret) => secret.name)).toEqual(["OPENAI_API_KEY", "Stripe key"]);
  });

  it("drops an environment value shorter than the minimum", async () => {
    const secrets = await maskableSecrets({
      loadVault: async () => fakeVault([]),
      env: () => [{ name: "SHORT_TOKEN", value: "z".repeat(MIN_MASKABLE_SECRET_LENGTH - 1) }],
    });
    expect(secrets).toEqual([]);
  });

  it("reads the vault once and again only when its generation moves", async () => {
    const vault = fakeVault([{ name: "Stripe key", values: [stored("stripe")] }]);
    const deps = { loadVault: async () => vault, env: () => [], now: () => 1_000 };
    await maskableSecrets(deps);
    await maskableSecrets(deps);
    expect(vault.listMaskableSecrets).toHaveBeenCalledTimes(1);
    vault.generation = 2;
    await maskableSecrets(deps);
    expect(vault.listMaskableSecrets).toHaveBeenCalledTimes(2);
  });

  it("masks the environment alone when the vault is locked, and tries the vault again a minute later", async () => {
    let now = 1_000;
    const loadVault = vi.fn(async (): Promise<MaskSecretsVault> => {
      throw new Error("Vault is locked: key unavailable");
    });
    const deps = { loadVault, env: () => [{ name: "GATEWAY_TOKEN", value: stored("gateway") }], now: () => now };
    expect((await maskableSecrets(deps)).map((secret) => secret.name)).toEqual(["GATEWAY_TOKEN"]);
    await maskableSecrets(deps);
    expect(loadVault).toHaveBeenCalledTimes(1);
    now += 60_000;
    await maskableSecrets(deps);
    expect(loadVault).toHaveBeenCalledTimes(2);
  });
});
