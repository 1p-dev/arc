import { describe, expect, it } from "vitest";
import {
  REDACTED_SENTINEL,
  isRedactedSentinel,
  redactConfigSnapshot,
  restoreRedactedValues as restoreRedactedValues_orig,
} from "./redact-snapshot.js";
import { redactSnapshotTestHints as mainSchemaHints } from "./redact-snapshot.test-hints.js";
import type { ConfigUiHints } from "./schema.js";
import { restoreRedactedSecretRefs } from "./secret-ref-guard.js";
import type { ConfigFileSnapshot } from "./types.player-one.js";

type TestSnapshot<TConfig extends Record<string, unknown>> = ConfigFileSnapshot & {
  parsed: TConfig;
  resolved: TConfig;
  config: TConfig;
};

function makeSnapshot<TConfig extends Record<string, unknown>>(config: TConfig, raw?: string): TestSnapshot<TConfig> {
  return {
    path: "/home/user/.1p/config.json5",
    exists: true,
    raw: raw ?? JSON.stringify(config),
    parsed: config,
    resolved: config as ConfigFileSnapshot["resolved"],
    valid: true,
    config: config as ConfigFileSnapshot["config"],
    hash: "abc123",
    issues: [],
    warnings: [],
    legacyIssues: [],
  } as unknown as TestSnapshot<TConfig>;
}

function restoreRedactedValues<TOriginal>(incoming: unknown, original: TOriginal, hints?: ConfigUiHints): TOriginal {
  const result = restoreRedactedValues_orig(incoming, original, hints);
  expect(result.ok).toBe(true);
  return result.result as TOriginal;
}

describe("restoreRedactedValues", () => {
  it("restores redacted URL endpoint fields on round-trip", () => {
    const incoming = {
      models: {
        providers: {
          openai: { baseUrl: REDACTED_SENTINEL },
        },
      },
    };
    const original = {
      models: {
        providers: {
          openai: { baseUrl: "https://alice:secret@example.test/v1" },
        },
      },
    };
    const result = restoreRedactedValues(incoming, original, mainSchemaHints);
    expect(result.models.providers.openai.baseUrl).toBe("https://alice:secret@example.test/v1");
  });

  it("restores sentinel values from original config", () => {
    const incoming = {
      gateway: { auth: { token: REDACTED_SENTINEL } },
    };
    const original = {
      gateway: { auth: { token: "real-secret-token-value" } },
    };
    const result = restoreRedactedValues(incoming, original) as typeof incoming;
    expect(result.gateway.auth.token).toBe("real-secret-token-value");
  });

  // Operator ruling 45. A UI tab opened before the upgrade, or a config
  // copied out of an old transcript, writes back the sentinel the old build
  // redacted with. Saved as it stands, it would replace a real secret with
  // the sentinel's own text.
  describe("the sentinel an older build redacted with", () => {
    // Literal on purpose: what an old UI tab holds in place of each secret.
    const OLD = "__OPENCLAW_REDACTED__";

    it("is a sentinel, and lookalikes are not", () => {
      expect(isRedactedSentinel(OLD)).toBe(true);
      expect(isRedactedSentinel(REDACTED_SENTINEL)).toBe(true);
      expect(isRedactedSentinel("__OPENCLAW_REDACTED__ ")).toBe(false);
      expect(isRedactedSentinel("__EASY_REDACTED__")).toBe(false);
      expect(isRedactedSentinel(undefined)).toBe(false);
    });

    it("restores the stored secret, with hints and without", () => {
      const incoming = { gateway: { auth: { token: OLD } }, models: { providers: { openai: { apiKey: OLD } } } };
      const original = {
        gateway: { auth: { token: "real-secret-token-value" } },
        models: { providers: { openai: { apiKey: "sk-real-key-value" } } },
      };
      for (const hints of [undefined, mainSchemaHints]) {
        const result = restoreRedactedValues(incoming, original, hints) as typeof incoming;
        expect(result.gateway.auth.token).toBe("real-secret-token-value");
        expect(result.models.providers.openai.apiKey).toBe("sk-real-key-value");
      }
    });

    it("restores a sensitive array item and a secret reference's id", () => {
      const hints: ConfigUiHints = { "channels.slack.accounts[].botToken": { sensitive: true } };
      const items = restoreRedactedValues(
        { channels: { slack: { accounts: [{ botToken: OLD }] } } },
        { channels: { slack: { accounts: [{ botToken: "original-token" }] } } },
        hints,
      ) as { channels: { slack: { accounts: Array<{ botToken: string }> } } };
      expect(items.channels.slack.accounts[0].botToken).toBe("original-token");

      const ref = (id: string) => ({ source: "vault", provider: "player-one", id });
      const refs = restoreRedactedValues(
        { channels: { telegram: { botToken: ref(OLD) } } },
        { channels: { telegram: { botToken: ref("vault-item-1") } } },
      ) as { channels: { telegram: { botToken: { id: string } } } };
      expect(refs.channels.telegram.botToken.id).toBe("vault-item-1");

      // The write guard that repairs a ref after the fact takes it too.
      const next = { channels: { telegram: { botToken: ref(OLD) } } };
      const repaired = restoreRedactedSecretRefs(next, { channels: { telegram: { botToken: ref("vault-item-1") } } });
      expect(repaired.restored).toEqual(["channels.telegram.botToken"]);
      expect(next.channels.telegram.botToken.id).toBe("vault-item-1");
    });

    it("is refused, never saved, when there is nothing stored to restore", () => {
      const result = restoreRedactedValues_orig({ channels: { newChannel: { token: OLD } } }, {});
      expect(result.ok).toBe(false);
      expect(result.humanReadableMessage).toContain("channels.newChannel.token");
    });
  });

  it("preserves explicitly changed sensitive values", () => {
    const incoming = {
      gateway: { auth: { token: "new-token-value-from-user" } },
    };
    const original = {
      gateway: { auth: { token: "old-token-value" } },
    };
    const result = restoreRedactedValues(incoming, original) as typeof incoming;
    expect(result.gateway.auth.token).toBe("new-token-value-from-user");
  });

  it("preserves non-sensitive fields unchanged", () => {
    const incoming = {
      ui: { seamColor: "#ff0000" },
      gateway: { port: 9999, auth: { token: REDACTED_SENTINEL } },
    };
    const original = {
      ui: { seamColor: "#0088cc" },
      gateway: { port: 18789, auth: { token: "real-secret" } },
    };
    const result = restoreRedactedValues(incoming, original) as typeof incoming;
    expect(result.ui.seamColor).toBe("#ff0000");
    expect(result.gateway.port).toBe(9999);
    expect(result.gateway.auth.token).toBe("real-secret");
  });

  it("handles deeply nested sentinel restoration", () => {
    const incoming = {
      channels: {
        slack: {
          accounts: {
            ws1: { botToken: REDACTED_SENTINEL },
            ws2: { botToken: "user-typed-new-token-value" },
          },
        },
      },
    };
    const original = {
      channels: {
        slack: {
          accounts: {
            ws1: { botToken: "original-ws1-token-value" },
            ws2: { botToken: "original-ws2-token-value" },
          },
        },
      },
    };
    const result = restoreRedactedValues(incoming, original) as typeof incoming;
    expect(result.channels.slack.accounts.ws1.botToken).toBe("original-ws1-token-value");
    expect(result.channels.slack.accounts.ws2.botToken).toBe("user-typed-new-token-value");
  });

  it("handles missing original gracefully", () => {
    const incoming = {
      channels: { newChannel: { token: REDACTED_SENTINEL } },
    };
    const original = {};
    expect(restoreRedactedValues_orig(incoming, original).ok).toBe(false);
  });

  it("rejects invalid restore inputs", () => {
    const invalidInputs = [null, undefined, "token-value"] as const;
    for (const input of invalidInputs) {
      const result = restoreRedactedValues_orig(input, { token: "x" });
      expect(result.ok).toBe(false);
    }
    expect(restoreRedactedValues_orig("token-value", { token: "x" })).toEqual({
      ok: false,
      error: "input not an object",
    });
  });

  it("returns a human-readable error when sentinel cannot be restored", () => {
    const incoming = {
      channels: { newChannel: { token: REDACTED_SENTINEL } },
    };
    const result = restoreRedactedValues_orig(incoming, {});
    expect(result.ok).toBe(false);
    expect(result.humanReadableMessage).toContain(REDACTED_SENTINEL);
    expect(result.humanReadableMessage).toContain("channels.newChannel.token");
  });

  it("keeps unmatched wildcard array entries unchanged outside extension paths", () => {
    const hints: ConfigUiHints = {
      "custom.*": { sensitive: true },
    };
    const incoming = {
      custom: { items: [REDACTED_SENTINEL] },
    };
    const original = {
      custom: { items: ["original-secret-value"] },
    };
    const result = restoreRedactedValues(incoming, original, hints) as typeof incoming;
    expect(result.custom.items[0]).toBe(REDACTED_SENTINEL);
  });

  it("round-trips config through redact → restore", () => {
    const originalConfig = {
      gateway: { auth: { token: "gateway-auth-secret-token-value" }, port: 18789 },
      channels: {
        slack: { botToken: "fake-slack-token-placeholder-value" },
        telegram: {
          botToken: "fake-telegram-token-placeholder-value",
          webhookSecret: "fake-tg-secret-placeholder-value",
        },
      },
      models: {
        providers: {
          openai: {
            apiKey: "sk-proj-fake-openai-api-key-value",
            baseUrl: "https://api.openai.com",
          },
        },
      },
      ui: { seamColor: "#0088cc" },
    };
    const snapshot = makeSnapshot(originalConfig);
    const redacted = redactConfigSnapshot(snapshot);
    const restored = restoreRedactedValues(redacted.config, snapshot.config);
    expect(restored).toEqual(originalConfig);
  });

  it("round-trips with uiHints for custom sensitive fields", () => {
    const hints: ConfigUiHints = {
      "custom.myApiKey": { sensitive: true },
      "custom.displayName": { sensitive: false },
    };
    const originalConfig = {
      custom: { myApiKey: "secret-custom-api-key-value", displayName: "My Bot" },
    };
    const snapshot = makeSnapshot(originalConfig);
    const redacted = redactConfigSnapshot(snapshot, hints);
    const custom = (redacted.config as typeof originalConfig).custom as Record<string, string>;
    expect(custom.myApiKey).toBe(REDACTED_SENTINEL);
    expect(custom.displayName).toBe("My Bot");

    const restored = restoreRedactedValues(redacted.config, snapshot.config, hints) as typeof originalConfig;
    expect(restored).toEqual(originalConfig);
  });

  it("restores with uiHints respecting sensitive:false override", () => {
    const hints: ConfigUiHints = {
      "gateway.auth.token": { sensitive: false },
    };
    const incoming = {
      gateway: { auth: { token: REDACTED_SENTINEL } },
    };
    const original = {
      gateway: { auth: { token: "real-secret" } },
    };
    const result = restoreRedactedValues(incoming, original, hints) as typeof incoming;
    expect(result.gateway.auth.token).toBe(REDACTED_SENTINEL);
  });

  it("restores array items using wildcard uiHints", () => {
    const hints: ConfigUiHints = {
      "channels.slack.accounts[].botToken": { sensitive: true },
    };
    const incoming = {
      channels: {
        slack: {
          accounts: [{ botToken: REDACTED_SENTINEL }, { botToken: "user-provided-new-token-value" }],
        },
      },
    };
    const original = {
      channels: {
        slack: {
          accounts: [{ botToken: "original-token-first-account" }, { botToken: "original-token-second-account" }],
        },
      },
    };
    const result = restoreRedactedValues(incoming, original, hints) as typeof incoming;
    expect(result.channels.slack.accounts[0].botToken).toBe("original-token-first-account");
    expect(result.channels.slack.accounts[1].botToken).toBe("user-provided-new-token-value");
  });

  // Issue #441 (2026-08-19). config.get redacts a secret reference by replacing
  // its `id` with the sentinel (`redactSecretRefId`). The restore side had no
  // matching rule: a ref's sentinel sits at `<path>.id`, so whether it came
  // back depended on the *parent* path happening to match a substring pattern
  // (`/api.?key/`, `/password/`, `/secret/`). `/token$/` is end-anchored, so
  // every `*token` ref stayed redacted and was written to disk as a pointer to
  // nothing. On mai that cost both Telegram bot tokens, both Slack tokens and
  // the runtime auth token, while every apiKey ref survived. The restore must
  // mirror the redaction: a ref-shaped node carrying the sentinel gets its id
  // back from the original at the same path, whatever the parent is called.
  describe("secret references (issue #441)", () => {
    const ref = (id: string) => ({ source: "vault", provider: "player-one", id });
    const hints: ConfigUiHints = {
      "channels.telegram.accounts.*.botToken": { sensitive: true },
      "channels.slack.botToken": { sensitive: true },
      "channels.slack.appToken": { sensitive: true },
      "gateway.auth.token": { sensitive: true },
      "talk.apiKey": { sensitive: true },
    };
    const original = {
      channels: {
        telegram: { accounts: { main: { botToken: ref("tg-main-id") } } },
        slack: { botToken: ref("slack-bot-id"), appToken: ref("slack-app-id") },
      },
      gateway: { auth: { token: ref("gateway-token-id") } },
      talk: { apiKey: ref("talk-key-id") },
    };

    it("restores every redacted ref id, token-named paths included", () => {
      const snapshot = makeSnapshot(original);
      const redacted = redactConfigSnapshot(snapshot, hints).config as unknown as typeof original;
      // Precondition: the snapshot handed out really is redacted at the id.
      expect(redacted.channels.telegram.accounts.main.botToken.id).toBe(REDACTED_SENTINEL);
      expect(redacted.gateway.auth.token.id).toBe(REDACTED_SENTINEL);

      const result = restoreRedactedValues(redacted, original, hints);
      expect(result.channels.telegram.accounts.main.botToken).toEqual(ref("tg-main-id"));
      expect(result.channels.slack.botToken).toEqual(ref("slack-bot-id"));
      expect(result.channels.slack.appToken).toEqual(ref("slack-app-id"));
      expect(result.gateway.auth.token).toEqual(ref("gateway-token-id"));
      expect(result.talk.apiKey).toEqual(ref("talk-key-id"));
      expect(JSON.stringify(result)).not.toContain(REDACTED_SENTINEL);
    });

    it("restores ref ids without uiHints (guessing path)", () => {
      const incoming = structuredClone(original) as Record<string, unknown>;
      (incoming as typeof original).channels.slack.botToken.id = REDACTED_SENTINEL;
      (incoming as typeof original).gateway.auth.token.id = REDACTED_SENTINEL;
      const result = restoreRedactedValues(incoming, original);
      expect(result.channels.slack.botToken.id).toBe("slack-bot-id");
      expect(result.gateway.auth.token.id).toBe("gateway-token-id");
    });

    it("restores ref ids inside arrays", () => {
      const arrayHints: ConfigUiHints = { "channels.slack.accounts[].botToken": { sensitive: true } };
      const arrayOriginal = {
        channels: { slack: { accounts: [{ botToken: ref("first-id") }, { botToken: ref("second-id") }] } },
      };
      const incoming = structuredClone(arrayOriginal);
      incoming.channels.slack.accounts[0].botToken.id = REDACTED_SENTINEL;
      incoming.channels.slack.accounts[1].botToken.id = REDACTED_SENTINEL;
      const result = restoreRedactedValues(incoming, arrayOriginal, arrayHints);
      expect(result.channels.slack.accounts[0].botToken.id).toBe("first-id");
      expect(result.channels.slack.accounts[1].botToken.id).toBe("second-id");
    });

    it("keeps a ref the caller deliberately rotated to a new id", () => {
      const incoming = structuredClone(original);
      incoming.channels.slack.botToken = ref("rotated-id");
      incoming.gateway.auth.token.id = REDACTED_SENTINEL;
      const result = restoreRedactedValues(incoming, original, hints);
      expect(result.channels.slack.botToken.id).toBe("rotated-id");
      expect(result.gateway.auth.token.id).toBe("gateway-token-id");
    });

    it("refuses a redacted ref that has nothing to restore from", () => {
      // A sentinel id with no stored ref at that path can only come from a
      // redacted snapshot of some other config; persisting it would leave the
      // secret unreachable. Same verdict as a plain sentinel with no original.
      const incoming = {
        channels: { slack: { botToken: ref(REDACTED_SENTINEL) } },
      };
      const result = restoreRedactedValues_orig(incoming, { channels: { slack: {} } }, hints);
      expect(result.ok).toBe(false);
      expect(result.humanReadableMessage).toContain("channels.slack.botToken");
    });
  });
});
