import { describe, expect, it } from "vitest";
import { requirePlayerOneEnvAlias } from "../canon/env-names.js";
import HOST_ENV_SECURITY_POLICY from "../infra/host-env-security-policy.json" with { type: "json" };
import { isVaultKeyMaterialEnvironmentVariable } from "./env-security.js";

/**
 * The KEK-in-the-environment guard, in both spellings.
 *
 * `EASY_VAULT_KEY` / `OPENCLAW_VAULT_KEY` became a canon pair on 2026-09-02,
 * and `applyPlayerOneEnvAliases` copies a pair's value into whichever spelling is
 * unset at boot. So a guard that named only the Player One spelling would, from
 * the moment the pair existed, let the same raw key through under the Player One
 * name -- into a systemd unit, a launchd plist, a scheduled-task script or a
 * child process environment. Both spellings are named here and in the host-env
 * policy's blocked list; this file pins that they stay named.
 */

const VAULT_KEY = requirePlayerOneEnvAlias("PLAYER_ONE_VAULT_KEY");

describe("isVaultKeyMaterialEnvironmentVariable", () => {
  it("recognises both spellings of the canon pair", () => {
    expect(isVaultKeyMaterialEnvironmentVariable(VAULT_KEY.easy)).toBe(true);
    expect(isVaultKeyMaterialEnvironmentVariable(VAULT_KEY.legacy)).toBe(true);
  });

  it("normalises case and surrounding whitespace", () => {
    expect(isVaultKeyMaterialEnvironmentVariable(` ${VAULT_KEY.easy.toLowerCase()} `)).toBe(true);
    expect(isVaultKeyMaterialEnvironmentVariable(VAULT_KEY.legacy.toLowerCase())).toBe(true);
  });

  it("does not claim the vault's other environment names", () => {
    // The control: this guard is only about raw key MATERIAL. The key-file
    // path, the key id and the auto-init switch are not secrets and must keep
    // reaching a unit file, or an operator's daemon loses its key ring.
    for (const name of [
      "PLAYER_ONE_VAULT_KEY_FILE",
      "PLAYER_ONE_VAULT_KEY_FILE",
      "PLAYER_ONE_VAULT_KEY_ID",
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

describe("the host-env security policy blocks both spellings", () => {
  it("lists the whole canon pair in blockedKeys", () => {
    const blocked = HOST_ENV_SECURITY_POLICY.blockedKeys as readonly string[];
    expect(blocked).toContain(VAULT_KEY.easy);
    expect(blocked).toContain(VAULT_KEY.legacy);
    // The control that the list is the one that matters, and that this
    // assertion could fail: it also carries the interpreter-hijack names.
    expect(blocked).toContain("NODE_OPTIONS");
  });
});
