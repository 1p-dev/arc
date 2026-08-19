import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import {
  applyLocalSetupWorkspaceConfig,
  ONBOARDING_DEFAULT_TOOLS_PROFILE,
} from "./onboard-config.js";

describe("applyLocalSetupWorkspaceConfig", () => {
  it("defaults local setup tool profile to coding", () => {
    expect(ONBOARDING_DEFAULT_TOOLS_PROFILE).toBe("coding");
  });

  it("applies the local setup defaults", () => {
    const baseConfig: OpenClawConfig = {};
    const result = applyLocalSetupWorkspaceConfig(baseConfig, "/tmp/workspace");

    expect(result.gateway?.mode).toBe("local");
    expect(result.agents?.defaults?.workspace).toBe("/tmp/workspace");
    expect(result.tools?.profile).toBe(ONBOARDING_DEFAULT_TOOLS_PROFILE);
  });

  /**
   * `session.dmScope` is accepted for compatibility but inert: direct messages are
   * always scoped per sender (#437). Onboarding must not write a key that does
   * nothing, and must not create an empty `session` block to hold it.
   */
  it("never writes the inert session.dmScope into a new config", () => {
    const result = applyLocalSetupWorkspaceConfig({}, "/tmp/workspace");

    expect(result.session?.dmScope).toBeUndefined();
    expect(Object.hasOwn(result, "session")).toBe(false);
  });

  it("leaves an existing dmScope untouched rather than rewriting it", () => {
    for (const dmScope of ["main", "per-account-channel-peer"] as const) {
      const result = applyLocalSetupWorkspaceConfig({ session: { dmScope } }, "/tmp/workspace");

      expect(result.session?.dmScope).toBe(dmScope);
    }
  });

  it("preserves an explicit tools.profile when already configured", () => {
    const baseConfig: OpenClawConfig = {
      tools: {
        profile: "full",
      },
    };
    const result = applyLocalSetupWorkspaceConfig(baseConfig, "/tmp/workspace");

    expect(result.tools?.profile).toBe("full");
  });
});
