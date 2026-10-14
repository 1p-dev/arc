import { describe, expect, it } from "vitest";
import { REDACTED_SENTINEL } from "./redact-snapshot.js";
import { restoreRedactedSecretRefs } from "./secret-ref-guard.js";

/**
 * The 2026-08-19 mai outage, in miniature: `config.get` returns a snapshot with
 * every secret ref's id replaced by the sentinel, and something wrote that
 * snapshot back. Five pointers were destroyed -- both Telegram bot tokens, both
 * Slack tokens and the runtime auth token -- and every channel that needed them
 * came up `not configured`.
 */
const redactedRef = () => ({ source: "vault", provider: "player-one", id: REDACTED_SENTINEL });

describe("restoreRedactedSecretRefs", () => {
  it("repairs a round-tripped snapshot from the config on disk", () => {
    const previous = {
      channels: {
        telegram: {
          accounts: {
            main: { botToken: { source: "vault", provider: "player-one", id: "2ac84e78-real" } },
            "frank-mai-test": {
              botToken: { source: "vault", provider: "player-one", id: "41a72368-real" },
            },
          },
        },
        slack: {
          botToken: { source: "vault", provider: "player-one", id: "a20b6890-real" },
          appToken: { source: "vault", provider: "player-one", id: "b5448dc9-real" },
        },
      },
      gateway: { auth: { token: { source: "vault", provider: "player-one", id: "33b2b9fd-real" } } },
    };
    const next = {
      channels: {
        telegram: {
          accounts: { main: { botToken: redactedRef() }, "frank-mai-test": { botToken: redactedRef() } },
        },
        slack: { botToken: redactedRef(), appToken: redactedRef() },
      },
      gateway: { auth: { token: redactedRef() } },
    };

    const result = restoreRedactedSecretRefs(next, previous);

    expect(result.unrecoverable).toEqual([]);
    expect(result.restored).toHaveLength(5);
    expect(next.channels.telegram.accounts.main.botToken.id).toBe("2ac84e78-real");
    expect(next.channels.telegram.accounts["frank-mai-test"].botToken.id).toBe("41a72368-real");
    expect(next.channels.slack.botToken.id).toBe("a20b6890-real");
    expect(next.channels.slack.appToken.id).toBe("b5448dc9-real");
    expect(next.gateway.auth.token.id).toBe("33b2b9fd-real");
    expect(JSON.stringify(next)).not.toContain(REDACTED_SENTINEL);
  });

  it("reports a sentinel it cannot recover rather than storing it", () => {
    // A brand-new secret that only ever existed in the redacted view. There is
    // nothing to fall back to, so the write must fail loudly instead of
    // persisting a pointer to nowhere.
    const result = restoreRedactedSecretRefs({ channels: { slack: { botToken: redactedRef() } } }, { channels: {} });
    expect(result.restored).toEqual([]);
    expect(result.unrecoverable).toEqual(["channels.slack.botToken"]);
  });

  it("leaves an honest write untouched", () => {
    const next = {
      channels: { slack: { botToken: { source: "vault", provider: "player-one", id: "new-id" } } },
    };
    const result = restoreRedactedSecretRefs(next, {
      channels: { slack: { botToken: { source: "vault", provider: "player-one", id: "old-id" } } },
    });
    expect(result).toEqual({ restored: [], unrecoverable: [] });
    // Rotating a secret to a genuinely different id must still work.
    expect(next.channels.slack.botToken.id).toBe("new-id");
  });

  it("walks arrays, so a ref inside a list is not missed", () => {
    const next = { accounts: [{ token: redactedRef() }, { token: redactedRef() }] };
    const previous = {
      accounts: [
        { token: { source: "vault", provider: "player-one", id: "first" } },
        { token: { source: "vault", provider: "player-one", id: "second" } },
      ],
    };
    const result = restoreRedactedSecretRefs(next, previous);
    expect(result.restored).toEqual(["accounts.0.token", "accounts.1.token"]);
    expect(next.accounts[0].token.id).toBe("first");
    expect(next.accounts[1].token.id).toBe("second");
  });

  it("does not treat a previous sentinel as a recovery source", () => {
    // Every backup on mai was already poisoned by the time anyone looked. A
    // sentinel must never be restored from another sentinel.
    const result = restoreRedactedSecretRefs(
      { gateway: { auth: { token: redactedRef() } } },
      { gateway: { auth: { token: redactedRef() } } },
    );
    expect(result.restored).toEqual([]);
    expect(result.unrecoverable).toEqual(["gateway.auth.token"]);
  });

  it("ignores values that merely look like config", () => {
    const next = { agents: { list: [{ id: "main", workspace: "~/main" }] }, note: "plain" };
    expect(restoreRedactedSecretRefs(next, {})).toEqual({ restored: [], unrecoverable: [] });
  });
});
