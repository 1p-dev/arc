// Microsoft 365 / Outlook mailboxes that refuse basic authentication (#723):
// the account-level auth mode, what the schema requires in each mode, what
// account resolution does with an oauth2 account, and how the sign-in token
// provider maps the gateway's answers onto the retry policy's vocabulary.
import { describe, expect, it, vi } from "vitest";
import { parseEmailChannelConfig, parseEmailChannelConfigLenient, resolveAccount } from "../src/accounts.js";
import { EmailOAuthTokenError, createConnectionAccessTokenProvider } from "../src/auth/access-token.js";
import { EmailAccountConfigSchema } from "../src/config-schema.js";
import type { ResolvedEmailAccount } from "../src/types.js";

const connectionRef = {
  source: "connection",
  provider: "player-one",
  adapter: "microsoft-365",
  id: "itm_m365",
} as const;
const oauth2 = { mode: "oauth2", provider: "microsoft-365", connectionRef } as const;

function account(overrides: Record<string, unknown> = {}) {
  return {
    address: "ian@example.com",
    inbound: {
      mode: "imap",
      imap: { host: "outlook.office365.com", user: "ian@example.com" },
    },
    outbound: {
      from: "ian@example.com",
      smtp: { host: "smtp.office365.com", port: 587, secure: false, user: "ian@example.com" },
    },
    ...overrides,
  };
}

describe("account auth mode (config)", () => {
  it("defaults to password mode, which still requires both pass slots", () => {
    const parsed = EmailAccountConfigSchema.parse(
      account({
        inbound: { mode: "imap", imap: { host: "h", user: "u", pass: "app-password" } },
        outbound: { from: "ian@example.com", smtp: { host: "h", user: "u", pass: "app-password" } },
      }),
    );
    expect(parsed.auth).toEqual({ mode: "password" });

    const missing = EmailAccountConfigSchema.safeParse(account());
    expect(missing.success).toBe(false);
    expect(missing.success ? [] : missing.error.issues.map((issue) => issue.path.join("."))).toEqual([
      "inbound.imap.pass",
      "outbound.smtp.pass",
    ]);
  });

  it("accepts an oauth2 account with no pass slots at all", () => {
    const parsed = EmailAccountConfigSchema.parse(account({ auth: oauth2 }));
    expect(parsed.auth).toEqual(oauth2);
    expect(parsed.inbound?.mode === "imap" && parsed.inbound.imap.pass).toBeUndefined();
    expect(parsed.outbound.smtp?.pass).toBeUndefined();
  });

  it("does not demand outbound.smtp for a Google Workspace oauth2 account, while keeping it required for others", () => {
    const googleAuth = {
      mode: "oauth2" as const,
      provider: "google-workspace" as const,
      connectionRef: { ...connectionRef, adapter: "google-workspace" as const },
    };
    const sendOnlyGoogle = EmailAccountConfigSchema.safeParse({
      address: "jane@example.com",
      auth: googleAuth,
      outbound: { from: "Jane <jane@example.com>" },
    });
    expect(sendOnlyGoogle.success).toBe(true);
    if (sendOnlyGoogle.success) {
      expect(sendOnlyGoogle.data.outbound.smtp).toBeUndefined();
    }

    // Backward compatibility: an existing Google oauth2 account that still has outbound.smtp also parses.
    expect(EmailAccountConfigSchema.safeParse(account({ auth: googleAuth })).success).toBe(true);

    // Microsoft 365 oauth2 and password accounts still require outbound.smtp.
    const m365NoSmtp = EmailAccountConfigSchema.safeParse({
      address: "ian@example.com",
      auth: oauth2,
      outbound: { from: "ian@example.com" },
    });
    expect(m365NoSmtp.success).toBe(false);
    expect(m365NoSmtp.success ? [] : m365NoSmtp.error.issues.map((i) => i.path.join("."))).toContain("outbound.smtp");

    const passwordNoSmtp = EmailAccountConfigSchema.safeParse({
      address: "ian@example.com",
      outbound: { from: "ian@example.com" },
    });
    expect(passwordNoSmtp.success).toBe(false);
    expect(passwordNoSmtp.success ? [] : passwordNoSmtp.error.issues.map((i) => i.path.join("."))).toContain(
      "outbound.smtp",
    );
  });

  it("accepts a send-only oauth2 account", () => {
    const parsed = EmailAccountConfigSchema.parse(account({ auth: oauth2, inbound: undefined }));
    expect(parsed.inbound).toBeUndefined();
    expect(parsed.auth.mode).toBe("oauth2");
  });

  it("knows the Microsoft 365 and Google connections, takes a matching pair, and only the native reference shape", () => {
    expect(
      EmailAccountConfigSchema.safeParse(
        account({
          auth: {
            mode: "oauth2",
            provider: "google-workspace",
            connectionRef: { ...connectionRef, adapter: "google-workspace" },
          },
        }),
      ).success,
    ).toBe(true);
    for (const auth of [
      { mode: "oauth2", provider: "google-workspace", connectionRef },
      { mode: "oauth2", provider: "dropbox", connectionRef: { ...connectionRef, adapter: "dropbox" } },
      { mode: "oauth2", provider: "microsoft-365", connectionRef: { ...connectionRef, adapter: "google-workspace" } },
      {
        mode: "oauth2",
        provider: "microsoft-365",
        connectionRef: { source: "vault", provider: "player-one", id: "x" },
      },
      { mode: "oauth2", provider: "microsoft-365" },
      { mode: "token" },
    ]) {
      expect(EmailAccountConfigSchema.safeParse(account({ auth })).success).toBe(false);
    }
  });

  it("degrades a broken oauth2 account alone, exactly like a broken password account", () => {
    const parsed = parseEmailChannelConfigLenient({
      accounts: {
        good: account({ auth: oauth2 }),
        bad: account({ auth: { mode: "oauth2", provider: "microsoft-365" } }),
      },
    });
    expect(Object.keys(parsed.config.accounts)).toEqual(["good"]);
    expect(parsed.invalidAccounts).toEqual({ bad: { address: "ian@example.com" } });
  });
});

describe("resolveAccount for an oauth2 account", () => {
  it("resolves no password and carries the auth block for the sign-in paths", async () => {
    const cfg = parseEmailChannelConfig({ accounts: { m365: account({ auth: oauth2 }) } });
    const resolved = await resolveAccount(cfg, "m365");
    expect(resolved.auth).toEqual(oauth2);
    expect(resolved.resolvedSecrets).toEqual({ inboundPass: "", outboundPass: "" });
  });

  it("ignores a stray pass slot on an oauth2 account instead of resolving it", async () => {
    // A blank pass is the gateway's disabled-credential placeholder and fails
    // a password account. In oauth2 mode it is not consulted at all.
    const cfg = parseEmailChannelConfig({
      accounts: {
        m365: account({
          auth: oauth2,
          outbound: { from: "ian@example.com", smtp: { host: "h", user: "u", pass: "" } },
        }),
      },
    });
    await expect(resolveAccount(cfg, "m365")).resolves.toMatchObject({ auth: oauth2 });
  });
});

describe("connection access token provider", () => {
  const resolved = {
    accountId: "m365",
    address: "ian@example.com",
    auth: oauth2,
  } as unknown as ResolvedEmailAccount;

  it("asks the gateway for the connection's token, forcing a refresh when the last one was refused", async () => {
    const mailboxAccessToken = vi.fn(async () => ({ accessToken: "tok-1", expiresAt: 42 })); // secret-scan-ok: fixture
    const provider = createConnectionAccessTokenProvider(resolved, () => ({ mailboxAccessToken }));
    await expect(provider({ renew: false })).resolves.toEqual({ accessToken: "tok-1", expiresAt: 42 });
    expect(mailboxAccessToken).toHaveBeenLastCalledWith({ connectionRef });
    await provider({ renew: true });
    expect(mailboxAccessToken).toHaveBeenLastCalledWith({ connectionRef, forceRefresh: true });
    await provider({ renew: false, purpose: "send" });
    expect(mailboxAccessToken).toHaveBeenLastCalledWith({ connectionRef, purpose: "send" });
  });

  it("maps missing send capability on purpose=send to OAUTH_SEND_SCOPE_MISSING without leaking provider text", async () => {
    const scopeMissing = createConnectionAccessTokenProvider(resolved, () => ({
      mailboxAccessToken: async () => {
        throw Object.assign(new Error("Google Workspace connection lacks permission to send; secret-detail-99"), {
          code: "missing_capability",
        });
      },
    }));
    await expect(scopeMissing({ renew: false, purpose: "send" })).rejects.toMatchObject({
      name: "EmailOAuthTokenError",
      code: "OAUTH_SEND_SCOPE_MISSING",
      message: expect.stringContaining("lacks permission to send"),
    });
    await expect(scopeMissing({ renew: false, purpose: "send" })).rejects.toThrow(
      expect.not.stringContaining("secret-detail-99"),
    );
  });

  it("maps the gateway's answers onto the two typed errors and never carries its text", async () => {
    const reconnect = createConnectionAccessTokenProvider(resolved, () => ({
      mailboxAccessToken: async () => {
        throw new Error("Microsoft 365 connection needs to be reconnected (AADSTS-private-detail)");
      },
    }));
    await expect(reconnect({ renew: false })).rejects.toMatchObject({
      name: "EmailOAuthTokenError",
      code: "OAUTH_RECONNECT_REQUIRED",
      message: expect.stringContaining("ian@example.com"),
    });
    await expect(reconnect({ renew: false })).rejects.toThrow(expect.not.stringContaining("AADSTS"));

    const unavailable = createConnectionAccessTokenProvider(resolved, () => ({
      mailboxAccessToken: async () => {
        throw new Error("Microsoft 365 access token refresh failed");
      },
    }));
    await expect(unavailable({ renew: false })).rejects.toMatchObject({ code: "OAUTH_TOKEN_UNAVAILABLE" });

    const empty = createConnectionAccessTokenProvider(resolved, () => ({
      mailboxAccessToken: async () => ({ accessToken: "", expiresAt: 0 }),
    }));
    await expect(empty({ renew: false })).rejects.toBeInstanceOf(EmailOAuthTokenError);
  });

  it("refuses to be built for a password account", () => {
    expect(() =>
      createConnectionAccessTokenProvider({ ...resolved, auth: { mode: "password" } }, () => ({
        mailboxAccessToken: vi.fn(),
      })),
    ).toThrow("does not sign in with OAuth");
  });
});
