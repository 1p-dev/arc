import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveSlackAccount } from "../../extensions/slack/src/accounts.js";
import type { AuthProfileStore } from "../agents/auth-profiles.js";
import type { OpenClawConfig } from "../config/config.js";

// resolveRuntimeWebTools (run inside prepareSecretsRuntimeSnapshot) loads the
// web-search provider registry; stub it out -- these tests have no web search.
vi.mock("../plugins/web-search-providers.js", () => ({
  resolveBundledPluginWebSearchProviders: () => [],
}));
vi.mock("../plugins/web-search-providers.runtime.js", () => ({
  resolvePluginWebSearchProviders: () => [],
}));

import { clearSecretsRuntimeSnapshot, prepareSecretsRuntimeSnapshot } from "./runtime.js";

const asConfig = (value: unknown): OpenClawConfig => value as OpenClawConfig;
const emptyAuthStore = (): AuthProfileStore => ({ version: 1, profiles: {} });
const envRef = (id: string) => ({ source: "env", provider: "default", id }) as const;

const CHANNEL_DEGRADED = "CHANNEL_SECRET_UNRESOLVED_DISABLED";
const INACTIVE_SURFACE = "SECRETS_REF_IGNORED_INACTIVE_SURFACE";

type MatrixChannelShape = {
  accessToken?: unknown;
  password?: unknown;
  accounts?: Record<string, { accessToken?: unknown; password?: unknown }>;
};

const readMatrixChannel = (config: OpenClawConfig): MatrixChannelShape =>
  ((config.channels ?? {}) as Record<string, unknown>).matrix as MatrixChannelShape;

// The real config from incident 2026-06-20 (tenant-3c4d5e60). It lives in the
// gitignored .local/ (it carries operator PII), so we load it at runtime when
// present and skip otherwise. This is the exact config that crash-looped: an
// enabled Telegram channel whose botToken env ref (TELEGRAM_BOT_TOKEN) was never
// provisioned in the pod.
function loadIncidentConfig(): OpenClawConfig | null {
  const candidates = [
    path.resolve(process.cwd(), "..", ".local", "openclaw-3c4d5e60-failed-telegram.json"),
    path.resolve(process.cwd(), ".local", "openclaw-3c4d5e60-failed-telegram.json"),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        return JSON.parse(fs.readFileSync(candidate, "utf-8")) as OpenClawConfig;
      }
    } catch {
      // fall through to the next candidate / skip
    }
  }
  return null;
}

const incidentConfig = loadIncidentConfig();

describe("prepareSecretsRuntimeSnapshot — optional channel secrets", () => {
  afterEach(() => {
    clearSecretsRuntimeSnapshot();
  });

  it("degrades (does not throw) when an enabled channel's bot token cannot resolve", async () => {
    const config = asConfig({
      channels: {
        telegram: {
          enabled: true,
          botToken: envRef("TEST_TG_TOKEN_DEFINITELY_MISSING"),
        },
      },
    });

    const snapshot = await prepareSecretsRuntimeSnapshot({
      config,
      env: {},
      loadAuthStore: emptyAuthStore,
    });

    const warning = snapshot.warnings.find(
      (entry) => entry.code === CHANNEL_DEGRADED && entry.path === "channels.telegram.botToken",
    );
    expect(warning).toBeDefined();
    // The unresolved surface is cleared so channel startup sees "no token"
    // rather than an unresolved SecretRef object.
    expect(
      ((snapshot.config.channels?.telegram ?? {}) as { botToken?: unknown }).botToken,
    ).toBeUndefined();
  });

  it("resolves the channel secret normally when the env var is present", async () => {
    const config = asConfig({
      channels: {
        telegram: {
          enabled: true,
          botToken: envRef("TEST_TG_TOKEN_PRESENT"),
        },
      },
    });

    const snapshot = await prepareSecretsRuntimeSnapshot({
      config,
      env: { TEST_TG_TOKEN_PRESENT: "tg-secret-value" },
      loadAuthStore: emptyAuthStore,
    });

    expect(((snapshot.config.channels?.telegram ?? {}) as { botToken?: unknown }).botToken).toBe(
      "tg-secret-value",
    );
    expect(snapshot.warnings.some((entry) => entry.code === CHANNEL_DEGRADED)).toBe(false);
  });

  it("disables a non-integration consumer when its credential cannot resolve", async () => {
    const config = asConfig({
      cron: {
        webhookToken: envRef("TEST_CRON_TOKEN_DEFINITELY_MISSING"),
      },
    });

    const snapshot = await prepareSecretsRuntimeSnapshot({
      config,
      env: {},
      loadAuthStore: emptyAuthStore,
    });

    expect(snapshot.config.cron?.webhookToken).toBeUndefined();
    expect(snapshot.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "SECRET_UNRESOLVED_DISABLED",
          path: "cron.webhookToken",
          message: expect.stringContaining("TEST_CRON_TOKEN_DEFINITELY_MISSING"),
        }),
      ]),
    );
  });

  it("does not emit a degraded warning for a disabled channel's missing secret", async () => {
    const config = asConfig({
      channels: {
        telegram: {
          enabled: false,
          botToken: envRef("TEST_TG_TOKEN_DISABLED_MISSING"),
        },
      },
    });

    const snapshot = await prepareSecretsRuntimeSnapshot({
      config,
      env: {},
      loadAuthStore: emptyAuthStore,
    });

    // Disabled surface is inactive -- it is skipped during collection, so there
    // is no degraded-channel warning (and certainly no throw).
    expect(snapshot.warnings.some((entry) => entry.code === CHANNEL_DEGRADED)).toBe(false);
  });

  it("does not resolve disabled Telegram account SecretRefs", async () => {
    const config = asConfig({
      channels: {
        telegram: {
          accounts: {
            disabled: {
              enabled: false,
              botToken: envRef("TEST_DISABLED_TG_TOKEN_PRESENT"),
            },
            work: {
              botToken: envRef("TEST_WORK_TG_TOKEN_PRESENT"),
            },
          },
        },
      },
    });

    const snapshot = await prepareSecretsRuntimeSnapshot({
      config,
      env: {
        TEST_DISABLED_TG_TOKEN_PRESENT: "disabled-token",
        TEST_WORK_TG_TOKEN_PRESENT: "work-token",
      },
      loadAuthStore: emptyAuthStore,
    });

    const accounts = snapshot.config.channels?.telegram?.accounts as
      | Record<string, { botToken?: unknown }>
      | undefined;
    expect(accounts?.disabled?.botToken).toEqual(envRef("TEST_DISABLED_TG_TOKEN_PRESENT"));
    expect(accounts?.work?.botToken).toBe("work-token");
  });

  it("leaves a top-level Telegram SecretRef unresolved when only a disabled account inherits it", async () => {
    const config = asConfig({
      channels: {
        telegram: {
          botToken: envRef("TEST_INACTIVE_TOP_LEVEL_TG_TOKEN"),
          accounts: {
            disabled: { enabled: false },
            work: { botToken: envRef("TEST_WORK_TG_OVERRIDE") },
          },
        },
      },
    });

    const snapshot = await prepareSecretsRuntimeSnapshot({
      config,
      env: {
        TEST_INACTIVE_TOP_LEVEL_TG_TOKEN: "inactive-top-level-token",
        TEST_WORK_TG_OVERRIDE: "work-token",
      },
      loadAuthStore: emptyAuthStore,
    });

    const telegram = snapshot.config.channels?.telegram;
    expect(telegram?.botToken).toEqual(envRef("TEST_INACTIVE_TOP_LEVEL_TG_TOKEN"));
    expect(telegram?.accounts?.work?.botToken).toBe("work-token");
  });

  it("degrades only the failing channel and keeps a sibling channel that resolves", async () => {
    const config = asConfig({
      channels: {
        telegram: {
          enabled: true,
          botToken: envRef("TEST_TG_MISSING_SIBLING"),
        },
        discord: {
          enabled: true,
          token: envRef("TEST_DISCORD_PRESENT_SIBLING"),
        },
      },
    });

    const snapshot = await prepareSecretsRuntimeSnapshot({
      config,
      env: { TEST_DISCORD_PRESENT_SIBLING: "discord-secret" },
      loadAuthStore: emptyAuthStore,
    });

    // Telegram degraded + cleared...
    expect(
      snapshot.warnings.some(
        (entry) => entry.code === CHANNEL_DEGRADED && entry.path === "channels.telegram.botToken",
      ),
    ).toBe(true);
    expect(
      ((snapshot.config.channels?.telegram ?? {}) as { botToken?: unknown }).botToken,
    ).toBeUndefined();
    // ...Discord resolved.
    expect(((snapshot.config.channels?.discord ?? {}) as { token?: unknown }).token).toBe(
      "discord-secret",
    );
  });

  it("does not inherit top-level Slack credentials when an account's own refs fail", async () => {
    const config = asConfig({
      channels: {
        slack: {
          botToken: envRef("TEST_SLACK_BASE_BOT"),
          appToken: envRef("TEST_SLACK_BASE_APP"),
          accounts: {
            healthy: {
              botToken: envRef("TEST_SLACK_HEALTHY_BOT"),
              appToken: envRef("TEST_SLACK_HEALTHY_APP"),
            },
            broken: {
              botToken: envRef("TEST_SLACK_BROKEN_BOT_MISSING"),
              appToken: envRef("TEST_SLACK_BROKEN_APP_MISSING"),
            },
          },
        },
      },
    });

    const snapshot = await prepareSecretsRuntimeSnapshot({
      config,
      env: {
        TEST_SLACK_BASE_BOT: "xoxb-base", // secret-scan-ok: dummy test credential
        TEST_SLACK_BASE_APP: "xapp-base", // secret-scan-ok: dummy test credential
        TEST_SLACK_HEALTHY_BOT: "xoxb-healthy", // secret-scan-ok: dummy test credential
        TEST_SLACK_HEALTHY_APP: "xapp-healthy", // secret-scan-ok: dummy test credential
      },
      loadAuthStore: emptyAuthStore,
    });

    const brokenConfig = snapshot.config.channels?.slack?.accounts?.broken;
    expect(brokenConfig).toHaveProperty("botToken", undefined);
    expect(brokenConfig).toHaveProperty("appToken", undefined);
    expect(snapshot.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: CHANNEL_DEGRADED,
          path: "channels.slack.accounts.broken.botToken",
        }),
        expect.objectContaining({
          code: CHANNEL_DEGRADED,
          path: "channels.slack.accounts.broken.appToken",
        }),
      ]),
    );

    const brokenAccount = resolveSlackAccount({
      cfg: snapshot.config,
      accountId: "broken",
    });
    expect(brokenAccount.botToken).toBeUndefined();
    expect(brokenAccount.appToken).toBeUndefined();
    expect(brokenAccount.botTokenSource).toBe("none");
    expect(brokenAccount.appTokenSource).toBe("none");
  });

  // A Matrix password stays live under token auth: cross-signing key upload, forced
  // cross-signing reset and device-deletion UIA all fall back to m.login.password. Treating
  // it as an inactive surface leaves the ref unresolved and silently breaks those paths.
  it("resolves a top-level Matrix password ref while an access token is configured", async () => {
    const config = asConfig({
      channels: {
        matrix: {
          homeserver: "https://matrix.example.org",
          userId: "@bot:example.org",
          accessToken: envRef("TEST_MATRIX_TOKEN"),
          password: envRef("TEST_MATRIX_PASSWORD"),
        },
      },
    });

    const snapshot = await prepareSecretsRuntimeSnapshot({
      config,
      env: {
        TEST_MATRIX_TOKEN: "syt-base", // secret-scan-ok: dummy test credential
        TEST_MATRIX_PASSWORD: "base-pass", // secret-scan-ok: dummy test credential
      },
      loadAuthStore: emptyAuthStore,
    });

    const matrix = readMatrixChannel(snapshot.config);
    expect(matrix.accessToken).toBe("syt-base");
    expect(matrix.password).toBe("base-pass");
    expect(snapshot.warnings.filter((entry) => entry.code === INACTIVE_SURFACE)).toEqual([]);
  });

  it("resolves an account Matrix password ref while an access token is configured", async () => {
    const config = asConfig({
      channels: {
        matrix: {
          homeserver: "https://matrix.example.org",
          accounts: {
            ops: {
              userId: "@ops:example.org",
              accessToken: envRef("TEST_MATRIX_OPS_TOKEN"),
              password: envRef("TEST_MATRIX_OPS_PASSWORD"),
            },
          },
        },
      },
    });

    const snapshot = await prepareSecretsRuntimeSnapshot({
      config,
      env: {
        TEST_MATRIX_OPS_TOKEN: "syt-ops", // secret-scan-ok: dummy test credential
        TEST_MATRIX_OPS_PASSWORD: "ops-pass", // secret-scan-ok: dummy test credential
      },
      loadAuthStore: emptyAuthStore,
    });

    const matrix = readMatrixChannel(snapshot.config);
    expect(matrix.accounts?.ops?.accessToken).toBe("syt-ops");
    expect(matrix.accounts?.ops?.password).toBe("ops-pass");
    expect(snapshot.warnings.filter((entry) => entry.code === INACTIVE_SURFACE)).toEqual([]);
  });

  // The collector decides activity from the CONFIGURED input while the Matrix resolver reads
  // the RESOLVED value. A token ref that cannot resolve degrades to undefined, so the
  // resolver falls back to password auth -- the password must already be resolved by then,
  // or its strict read hits a ref the collector deliberately skipped and throws.
  it("resolves the Matrix password when the access token ref degrades", async () => {
    const config = asConfig({
      channels: {
        matrix: {
          homeserver: "https://matrix.example.org",
          userId: "@bot:example.org",
          accessToken: envRef("TEST_MATRIX_TOKEN_MISSING"),
          password: envRef("TEST_MATRIX_PASSWORD"),
        },
      },
    });

    const snapshot = await prepareSecretsRuntimeSnapshot({
      config,
      env: {
        TEST_MATRIX_PASSWORD: "base-pass", // secret-scan-ok: dummy test credential
      },
      loadAuthStore: emptyAuthStore,
    });

    const matrix = readMatrixChannel(snapshot.config);
    expect(matrix.accessToken).toBeUndefined();
    expect(matrix.password).toBe("base-pass");
    expect(snapshot.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: CHANNEL_DEGRADED,
          path: "channels.matrix.accessToken",
        }),
      ]),
    );
  });

  it("does not resolve a disabled Matrix account's password", async () => {
    const config = asConfig({
      channels: {
        matrix: {
          accounts: {
            retired: {
              enabled: false,
              password: envRef("TEST_MATRIX_RETIRED_PASSWORD"),
            },
          },
        },
      },
    });

    const snapshot = await prepareSecretsRuntimeSnapshot({
      config,
      env: {
        TEST_MATRIX_RETIRED_PASSWORD: "retired-pass", // secret-scan-ok: dummy test credential
      },
      loadAuthStore: emptyAuthStore,
    });

    expect(readMatrixChannel(snapshot.config).accounts?.retired?.password).toEqual(
      envRef("TEST_MATRIX_RETIRED_PASSWORD"),
    );
  });

  it.skipIf(incidentConfig === null)(
    "reproduces incident 3c4d5e60: boots degraded instead of throwing when TELEGRAM_BOT_TOKEN is unset",
    async () => {
      const config = structuredClone(incidentConfig as OpenClawConfig);
      // Resolve the runtime snapshot with the env var ABSENT, exactly as the pod
      // was. Before the fix this threw "Startup failed: required secrets are
      // unavailable" and crash-looped; now it must resolve to a snapshot.
      const snapshot = await prepareSecretsRuntimeSnapshot({
        config,
        env: {},
        loadAuthStore: emptyAuthStore,
      });
      const warning = snapshot.warnings.find(
        (entry) => entry.code === CHANNEL_DEGRADED && entry.path === "channels.telegram.botToken",
      );
      expect(warning).toBeDefined();
      expect(
        ((snapshot.config.channels?.telegram ?? {}) as { botToken?: unknown }).botToken,
      ).toBeUndefined();
    },
  );

  it.skipIf(incidentConfig === null)(
    "resolves the incident config's Telegram token when TELEGRAM_BOT_TOKEN is provided",
    async () => {
      const config = structuredClone(incidentConfig as OpenClawConfig);
      const snapshot = await prepareSecretsRuntimeSnapshot({
        config,
        env: { TELEGRAM_BOT_TOKEN: "1234:real-bot-token" }, // secret-scan-ok (test fixture)
        loadAuthStore: emptyAuthStore,
      });
      expect(((snapshot.config.channels?.telegram ?? {}) as { botToken?: unknown }).botToken).toBe(
        "1234:real-bot-token",
      );
      expect(snapshot.warnings.some((entry) => entry.code === CHANNEL_DEGRADED)).toBe(false);
    },
  );
});
