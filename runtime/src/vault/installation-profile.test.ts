import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  getVaultInstallationProfile,
  initializeVaultInstallationProfile,
  resetVaultInstallationProfileCacheForTests,
  VAULT_INSTALLATION_PROFILE_FILENAME,
} from "./installation-profile.js";

const roots: string[] = [];

function temporaryRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-installation-profile-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  resetVaultInstallationProfileCacheForTests();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("vault installation profile", () => {
  it("auto-initializes demonstrably empty state as vault-native", () => {
    const root = temporaryRoot();
    const stateDir = path.join(root, "state");
    const homeDir = path.join(root, "home");

    expect(initializeVaultInstallationProfile({ stateDir, homeDir })).toMatchObject({
      profile: "vault-native",
      source: "gateway-empty-state",
      persisted: true,
      valid: true,
    });
  });

  it("defaults any pre-existing state to legacy compatibility", () => {
    const root = temporaryRoot();
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, "sessions.db"), "existing-state", "utf8");

    expect(initializeVaultInstallationProfile({ stateDir, homeDir: path.join(root, "home") })).toMatchObject({
      profile: "legacy-compatible",
      source: "legacy-default",
      persisted: true,
    });
  });

  it("honors an explicit profile only while no marker exists", () => {
    const root = temporaryRoot();
    const stateDir = path.join(root, "state");
    const first = initializeVaultInstallationProfile({
      stateDir,
      homeDir: path.join(root, "home"),
      env: { PLAYER_ONE_VAULT_INSTALLATION_PROFILE: "legacy-compatible" },
    });
    expect(first).toMatchObject({ profile: "legacy-compatible", source: "operator-env" });

    resetVaultInstallationProfileCacheForTests();
    expect(
      initializeVaultInstallationProfile({
        stateDir,
        homeDir: path.join(root, "home"),
        env: { PLAYER_ONE_VAULT_INSTALLATION_PROFILE: "vault-native" },
      }),
    ).toMatchObject({ profile: "legacy-compatible", source: "operator-env" });
  });

  it("treats an invalid marker as legacy and never overwrites it", () => {
    const root = temporaryRoot();
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const marker = path.join(stateDir, VAULT_INSTALLATION_PROFILE_FILENAME);
    fs.writeFileSync(marker, "not-json", "utf8");

    expect(initializeVaultInstallationProfile({ stateDir })).toMatchObject({
      profile: "legacy-compatible",
      persisted: false,
      valid: false,
    });
    expect(fs.readFileSync(marker, "utf8")).toBe("not-json");
  });

  it("reads a managed first-boot marker", () => {
    const root = temporaryRoot();
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, VAULT_INSTALLATION_PROFILE_FILENAME),
      JSON.stringify({ version: 1, profile: "vault-native", source: "managed-first-boot" }),
      "utf8",
    );

    expect(getVaultInstallationProfile({ stateDir })).toMatchObject({
      profile: "vault-native",
      source: "managed-first-boot",
      persisted: true,
    });
  });
});
