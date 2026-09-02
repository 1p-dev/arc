import { describe, expect, it } from "vitest";
import { msteamsPlugin } from "./channel.js";

describe("msteams channel config", () => {
  it("does not resolve an app-password SecretRef while disabled", async () => {
    const cfg = {
      channels: {
        msteams: {
          enabled: false,
          appId: "disabled-app",
          appPassword: {
            source: "env",
            provider: "default",
            id: "MSTEAMS_DISABLED_PASSWORD",
          },
          tenantId: "disabled-tenant",
        },
      },
    } as never;

    const account = msteamsPlugin.config.resolveAccount(cfg, "default");

    expect(account.enabled).toBe(false);
    expect(account.configured).toBe(true);
    expect(await msteamsPlugin.config.isConfigured?.(account, cfg)).toBe(true);
  });
});
