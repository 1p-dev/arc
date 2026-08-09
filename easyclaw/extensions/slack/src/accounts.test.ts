import { describe, expect, it } from "vitest";
import { resolveSlackAccount } from "./accounts.js";

describe("resolveSlackAccount allowFrom precedence", () => {
  it("prefers accounts.default.allowFrom over top-level for default account", () => {
    const resolved = resolveSlackAccount({
      cfg: {
        channels: {
          slack: {
            allowFrom: ["top"],
            accounts: {
              default: {
                botToken: "xoxb-default",
                appToken: "xapp-default",
                allowFrom: ["default"],
              },
            },
          },
        },
      },
      accountId: "default",
    });

    expect(resolved.config.allowFrom).toEqual(["default"]);
  });

  it("falls back to top-level allowFrom for named account without override", () => {
    const resolved = resolveSlackAccount({
      cfg: {
        channels: {
          slack: {
            allowFrom: ["top"],
            accounts: {
              work: { botToken: "xoxb-work", appToken: "xapp-work" },
            },
          },
        },
      },
      accountId: "work",
    });

    expect(resolved.config.allowFrom).toEqual(["top"]);
  });

  it("does not inherit default account allowFrom for named account when top-level is absent", () => {
    const resolved = resolveSlackAccount({
      cfg: {
        channels: {
          slack: {
            accounts: {
              default: {
                botToken: "xoxb-default",
                appToken: "xapp-default",
                allowFrom: ["default"],
              },
              work: { botToken: "xoxb-work", appToken: "xapp-work" },
            },
          },
        },
      },
      accountId: "work",
    });

    expect(resolved.config.allowFrom).toBeUndefined();
  });

  it("falls back to top-level dm.allowFrom when allowFrom alias is unset", () => {
    const resolved = resolveSlackAccount({
      cfg: {
        channels: {
          slack: {
            dm: { allowFrom: ["U123"] },
            accounts: {
              work: { botToken: "xoxb-work", appToken: "xapp-work" },
            },
          },
        },
      },
      accountId: "work",
    });

    expect(resolved.config.allowFrom).toBeUndefined();
    expect(resolved.config.dm?.allowFrom).toEqual(["U123"]);
  });

  it("does not resolve SecretRefs for a disabled account", () => {
    const resolved = resolveSlackAccount({
      cfg: {
        channels: {
          slack: {
            accounts: {
              disabled: {
                enabled: false,
                botToken: { source: "env", provider: "default", id: "SLACK_DISABLED_BOT" },
                appToken: { source: "env", provider: "default", id: "SLACK_DISABLED_APP" },
              } as never,
            },
          },
        },
      },
      accountId: "disabled",
    });

    expect(resolved.enabled).toBe(false);
    expect(resolved.botTokenSource).toBe("none");
    expect(resolved.appTokenSource).toBe("none");
  });

  it("does not resolve an app-token SecretRef in HTTP mode", () => {
    const resolved = resolveSlackAccount({
      cfg: {
        channels: {
          slack: {
            mode: "http",
            botToken: "xoxb-http",
            signingSecret: "configured-signing-value", // secret-scan-ok: dummy test credential
            appToken: {
              source: "env",
              provider: "default",
              id: "SLACK_INACTIVE_HTTP_APP_TOKEN",
            } as never,
          },
        },
      },
    });

    expect(resolved.enabled).toBe(true);
    expect(resolved.botTokenSource).toBe("config");
    expect(resolved.appTokenSource).toBe("none");
  });
});

describe("resolveSlackAccount typingReaction precedence", () => {
  it("inherits the top-level reaction and preserves an account-level opt-out", () => {
    const cfg = {
      channels: {
        slack: {
          typingReaction: "hourglass_flowing_sand",
          accounts: {
            work: { botToken: "xoxb-work", appToken: "xapp-work" },
            quiet: {
              botToken: "xoxb-quiet",
              appToken: "xapp-quiet",
              typingReaction: "",
            },
          },
        },
      },
    };

    expect(resolveSlackAccount({ cfg, accountId: "work" }).config.typingReaction).toBe(
      "hourglass_flowing_sand",
    );
    expect(resolveSlackAccount({ cfg, accountId: "quiet" }).config.typingReaction).toBe("");
  });
});
