import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../../config/config.js";
import { isBuiltInAcpBackend, resolveAcpInstallCommandHint, resolveConfiguredAcpBackendId } from "./install-hints.js";

function withAcpConfig(acp: PlayerOneConfig["acp"]): PlayerOneConfig {
  return { acp } as PlayerOneConfig;
}

describe("ACP install hints", () => {
  it("prefers explicit runtime install command", () => {
    const cfg = withAcpConfig({ runtime: { installCommand: "pnpm 1p plugins install something" } });
    expect(resolveAcpInstallCommandHint(cfg)).toBe("pnpm 1p plugins install something");
  });

  it("names Arc's own client when the config names no backend, or the retired acpx, and has nothing to install", () => {
    for (const cfg of [withAcpConfig({}), withAcpConfig({ backend: "acpx" }), withAcpConfig({ backend: "ACPX" })]) {
      expect(resolveConfiguredAcpBackendId(cfg)).toBe("arc");
      expect(resolveAcpInstallCommandHint(cfg)).toContain("Nothing to install");
    }
    expect(isBuiltInAcpBackend("arc")).toBe(true);
  });

  it("returns the generic plugin hint for any other backend", () => {
    const cfg = withAcpConfig({ backend: "custom-backend" });
    expect(resolveConfiguredAcpBackendId(cfg)).toBe("custom-backend");
    expect(isBuiltInAcpBackend("custom-backend")).toBe(false);
    expect(resolveAcpInstallCommandHint(cfg)).toContain('ACP backend "custom-backend"');
  });
});
