import { describe, expect, it } from "vitest";
import {
  CONTROL_UI_ALLOW_INSECURE_AUTH_DEFAULT,
  CONTROL_UI_HOST_HEADER_ORIGIN_FALLBACK_DEFAULT,
  isControlUiTrustToggleDisabled,
  resolveControlUiAllowInsecureAuth,
  resolveControlUiHostHeaderOriginFallback,
} from "./gateway-control-ui-defaults.js";

describe("Control UI trust toggle defaults", () => {
  it("declares both toggles on by the operator's ruling of 2026-09-08", () => {
    expect(CONTROL_UI_ALLOW_INSECURE_AUTH_DEFAULT).toBe(true);
    expect(CONTROL_UI_HOST_HEADER_ORIGIN_FALLBACK_DEFAULT).toBe(true);
  });

  it("resolves to the platform default when the key, the block or the whole config is missing", () => {
    for (const controlUi of [undefined, null, {}, { enabled: true } as Record<string, unknown>]) {
      expect(resolveControlUiAllowInsecureAuth(controlUi)).toBe(true);
      expect(resolveControlUiHostHeaderOriginFallback(controlUi)).toBe(true);
    }
  });

  it("keeps an explicit true at the platform default", () => {
    const controlUi = { allowInsecureAuth: true, dangerouslyAllowHostHeaderOriginFallback: true };
    expect(resolveControlUiAllowInsecureAuth(controlUi)).toBe(true);
    expect(resolveControlUiHostHeaderOriginFallback(controlUi)).toBe(true);
  });

  it("honours an explicit false", () => {
    const controlUi = { allowInsecureAuth: false, dangerouslyAllowHostHeaderOriginFallback: false };
    expect(resolveControlUiAllowInsecureAuth(controlUi)).toBe(false);
    expect(resolveControlUiHostHeaderOriginFallback(controlUi)).toBe(false);
  });

  it("resolves the two toggles independently", () => {
    expect(resolveControlUiAllowInsecureAuth({ dangerouslyAllowHostHeaderOriginFallback: false })).toBe(true);
    expect(resolveControlUiHostHeaderOriginFallback({ allowInsecureAuth: false })).toBe(true);
  });

  it("tells an explicit false apart from an unset key", () => {
    expect(isControlUiTrustToggleDisabled(false)).toBe(true);
    expect(isControlUiTrustToggleDisabled(undefined)).toBe(false);
    expect(isControlUiTrustToggleDisabled(true)).toBe(false);
  });
});
