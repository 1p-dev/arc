import { describe, expect, it } from "vitest";
import HOST_ENV_SECURITY_POLICY from "../infra/host-env-security-policy.json" with { type: "json" };
import { isVaultKeyMaterialEnvironmentVariable } from "./env-security.js";

/** The KEK-in-the-environment guard. */

const VAULT_KEY = "PLAYER_ONE_VAULT_KEY";

describe("isVaultKeyMaterialEnvironmentVariable", () => {
  it("recognises the key material name", () => {
    expect(isVaultKeyMaterialEnvironmentVariable(VAULT_KEY)).toBe(true);
  });

  it("normalises case and surrounding whitespace", () => {
    expect(isVaultKeyMaterialEnvironmentVariable(` ${VAULT_KEY.toLowerCase()} `)).toBe(true);
    expect(isVaultKeyMaterialEnvironmentVariable(VAULT_KEY.toLowerCase())).toBe(true);
  });

  it("does not claim the vault's other environment names", () => {
    // The control: this guard is only about raw key MATERIAL. The key-file
    // path, the key id and the auto-init switch are not secrets and must keep
    // reaching a unit file, or an operator's daemon loses its key ring.
    for (const name of [
      "PLAYER_ONE_VAULT_KEY_FILE",
      "PLAYER_ONE_VAULT_KEY_ID",
      "PLAYER_ONE_VAULT_ALLOW_ENV_KEY",
      "PLAYER_ONE_VAULT_AUTO_INIT",
      "PATH",
      "",
    ]) {
      expect(isVaultKeyMaterialEnvironmentVariable(name), name).toBe(false);
    }
  });
});

describe("the host-env security policy blocks the key material", () => {
  it("lists it in blockedKeys", () => {
    const blocked = HOST_ENV_SECURITY_POLICY.blockedKeys as readonly string[];
    expect(blocked).toContain(VAULT_KEY);
    // The control that the list is the one that matters, and that this
    // assertion could fail: it also carries the interpreter-hijack names.
    expect(blocked).toContain("NODE_OPTIONS");
  });
});
