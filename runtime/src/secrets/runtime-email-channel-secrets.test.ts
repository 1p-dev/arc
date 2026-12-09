// Regression tests for #501: the runtime resolves canonical SecretRefs (vault
// included) configured on native email account passwords into plaintext in the
// runtime snapshot before the email channel plugin consumes its config, and it
// grants the account-scoped integration principal use of a vault-backed item.
import { afterEach, describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles.js";
import type { PlayerOneConfig } from "../config/config.js";
import { collectConfigVaultGrantTargets } from "../vault/config-grants.js";
import { clearSecretsRuntimeSnapshot, prepareSecretsRuntimeSnapshot } from "./runtime.js";

const emptyAuthStore = (): AuthProfileStore => ({ version: 1, profiles: {} });
const asConfig = (value: unknown): PlayerOneConfig => value as PlayerOneConfig;
const envRef = (id: string) => ({ source: "env", provider: "default", id }) as const;

type EmailAccountRecord = {
  inbound: { mode: string; imap: Record<string, unknown> };
  outbound: { from: string; smtp: Record<string, unknown> };
};

const emailAccount = (pass: unknown): EmailAccountRecord => ({
  inbound: {
    mode: "imap",
    imap: { host: "mail.example.com", user: "betsy@example.com", pass },
  },
  outbound: {
    from: "betsy@example.com",
    smtp: { host: "mail.example.com", user: "betsy@example.com", pass },
  },
});

const emailChannelConfig = (accounts: Record<string, unknown>) => asConfig({ channels: { email: { accounts } } });

describe("email channel secret runtime (#501)", () => {
  afterEach(() => {
    clearSecretsRuntimeSnapshot();
  });

  it("resolves canonical refs on both email pass fields before plugin config is consumed", async () => {
    const snapshot = await prepareSecretsRuntimeSnapshot({
      config: emailChannelConfig({ main: emailAccount(envRef("MAIL_PASS")) }),
      env: { MAIL_PASS: "resolved-mailbox-pass" }, // secret-scan-ok
      agentDirs: ["/tmp/player-one-agent-main"],
      loadAuthStore: emptyAuthStore,
    });

    const channels = snapshot.config.channels as {
      email: { accounts: Record<string, EmailAccountRecord> };
    };
    expect(channels.email.accounts.main?.inbound.imap.pass).toBe("resolved-mailbox-pass");
    expect(channels.email.accounts.main?.outbound.smtp.pass).toBe("resolved-mailbox-pass");
  });

  it("blanks an unresolvable credential and warns, so only that account degrades", async () => {
    const snapshot = await prepareSecretsRuntimeSnapshot({
      config: emailChannelConfig({
        broken: emailAccount(envRef("MISSING_MAIL_PASS")),
        healthy: emailAccount(envRef("MAIL_PASS")),
      }),
      env: { MAIL_PASS: "resolved-mailbox-pass" }, // secret-scan-ok
      agentDirs: ["/tmp/player-one-agent-main"],
      loadAuthStore: emptyAuthStore,
    });

    const channels = snapshot.config.channels as {
      email: { accounts: Record<string, EmailAccountRecord> };
    };
    // Blank, not undefined: the email plugin keeps a blank-pass account
    // parseable and fails it at start with a per-account credential message.
    expect(channels.email.accounts.broken?.inbound.imap.pass).toBe("");
    expect(channels.email.accounts.broken?.outbound.smtp.pass).toBe("");
    expect(channels.email.accounts.healthy?.inbound.imap.pass).toBe("resolved-mailbox-pass");
    expect(
      snapshot.warnings.some(
        (warning) =>
          warning.code === "CHANNEL_SECRET_UNRESOLVED_DISABLED" &&
          warning.path.startsWith("channels.email.accounts.broken."),
      ),
    ).toBe(true);
  });

  it("leaves the email plugin's legacy {type} refs and plaintext strings untouched", async () => {
    const legacyRef = { type: "file", path: "/secrets/mail-pass" };
    const snapshot = await prepareSecretsRuntimeSnapshot({
      config: emailChannelConfig({
        legacy: emailAccount(legacyRef),
        plain: emailAccount("stored-plaintext"),
      }),
      env: {},
      agentDirs: ["/tmp/player-one-agent-main"],
      loadAuthStore: emptyAuthStore,
    });

    const channels = snapshot.config.channels as {
      email: { accounts: Record<string, EmailAccountRecord> };
    };
    expect(channels.email.accounts.legacy?.inbound.imap.pass).toEqual(legacyRef);
    expect(channels.email.accounts.plain?.inbound.imap.pass).toBe("stored-plaintext");
    expect(snapshot.warnings).toEqual([]);
  });

  it("skips a disabled account with an inactive-surface warning instead of resolving", async () => {
    const snapshot = await prepareSecretsRuntimeSnapshot({
      config: emailChannelConfig({
        off: { ...emailAccount(envRef("MISSING_MAIL_PASS")), enabled: false },
      }),
      env: {},
      agentDirs: ["/tmp/player-one-agent-main"],
      loadAuthStore: emptyAuthStore,
    });

    expect(
      snapshot.warnings.some(
        (warning) =>
          warning.code === "SECRETS_REF_IGNORED_INACTIVE_SURFACE" &&
          warning.path.startsWith("channels.email.accounts.off."),
      ),
    ).toBe(true);
  });

  it("leaves an oauth2 account alone: no pass slots, so nothing to resolve and nothing to warn about (#723)", async () => {
    const snapshot = await prepareSecretsRuntimeSnapshot({
      config: emailChannelConfig({
        m365: {
          address: "ian@example.com",
          auth: {
            mode: "oauth2",
            provider: "microsoft-365",
            connectionRef: { source: "connection", provider: "player-one", adapter: "microsoft-365", id: "itm_m365" },
          },
          inbound: { mode: "imap", imap: { host: "outlook.office365.com", user: "ian@example.com" } },
          outbound: { from: "ian@example.com", smtp: { host: "smtp.office365.com", user: "ian@example.com" } },
        },
      }),
      env: {},
      agentDirs: ["/tmp/player-one-agent-main"],
      loadAuthStore: emptyAuthStore,
    });
    const channels = snapshot.config.channels as {
      email: { accounts: Record<string, EmailAccountRecord & { auth: unknown }> };
    };
    expect(channels.email.accounts.m365?.inbound.imap).not.toHaveProperty("pass");
    expect(channels.email.accounts.m365?.outbound.smtp).not.toHaveProperty("pass");
    expect(channels.email.accounts.m365?.auth).toMatchObject({ mode: "oauth2" });
    expect(snapshot.warnings.filter((warning) => warning.path.startsWith("channels.email."))).toEqual([]);
  });

  it("handles a Google Workspace oauth2 account with no outbound.smtp block and produces no warnings", async () => {
    const snapshot = await prepareSecretsRuntimeSnapshot({
      config: emailChannelConfig({
        gmail: {
          address: "jane@example.com",
          auth: {
            mode: "oauth2",
            provider: "google-workspace",
            connectionRef: { source: "connection", provider: "player-one", adapter: "google-workspace", id: "itm_gw" },
          },
          outbound: { from: "Jane <jane@example.com>" },
        },
      }),
      env: {},
      agentDirs: ["/tmp/player-one-agent-main"],
      loadAuthStore: emptyAuthStore,
    });
    const channels = snapshot.config.channels as {
      email: { accounts: Record<string, { outbound: { smtp?: unknown }; auth: unknown }> };
    };
    expect(channels.email.accounts.gmail?.outbound.smtp).toBeUndefined();
    expect(channels.email.accounts.gmail?.auth).toMatchObject({ mode: "oauth2", provider: "google-workspace" });
    expect(snapshot.warnings.filter((warning) => warning.path.startsWith("channels.email."))).toEqual([]);
  });

  it("targets the account-scoped integration principal for a vault-backed email password", () => {
    const targets = collectConfigVaultGrantTargets(
      emailChannelConfig({
        main: emailAccount({ source: "vault", provider: "player-one", id: "itm_mailbox" }),
      }),
    );
    // Both pass fields reference the same item for the same principal, and the
    // collector dedupes on item + principal, so one grant target survives.
    expect(targets).toEqual([
      {
        itemId: "itm_mailbox",
        principalId: "channel:email:main",
        configPath: "channels.email.accounts.main.inbound.imap.pass",
      },
    ]);
  });
});
