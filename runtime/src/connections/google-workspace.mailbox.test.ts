import { describe, expect, it, vi } from "vitest";
import { EmailAuthConfigSchema } from "../../extensions/email/src/config-schema.js";
import { GMAIL_MAILBOX, googleWorkspaceScopes, normalizeGoogleWorkspaceOptions } from "./google-workspace-config.js";
import { serializeGoogleWorkspaceOAuthBundle } from "./google-workspace-oauth.js";
import { createGoogleWorkspaceConnectionAdapter } from "./google-workspace.js";

const bundleWith = (scopes: string[]) =>
  serializeGoogleWorkspaceOAuthBundle({
    clientId: "client.apps.googleusercontent.com", // secret-scan-ok: fixture
    clientSecret: "client-secret", // secret-scan-ok: fixture
    refreshToken: "refresh-token", // secret-scan-ok: fixture
    scopes,
  });

const adapterHolding = (material: Buffer, kind = "oauth-bundle") => {
  const item = {
    id: "item-1",
    status: "active",
    currentVersion: 1,
    metadata: { kind, tags: [], aliases: [], provenance: { provider: "google-workspace" } },
  };
  const projectBundle = vi.fn(async () => ({ token: Buffer.from("short-lived"), expiresAt: 99 })); // secret-scan-ok: fixture
  const adapter = createGoogleWorkspaceConnectionAdapter({
    callbackUrl: "https://tenant.example.test/oauth/google-workspace/callback",
    deliver: vi.fn(),
    store: {} as never,
    service: {
      getManagedItem: vi.fn(async () => item),
      resolveForIntegration: vi.fn(async () => material),
    } as never,
    accessTokenProjector: { projectBundle },
  });
  return { adapter, projectBundle };
};

describe("Gmail as an email inbox", () => {
  it("asks for the full mail scope only when turned on, and never without Gmail", () => {
    const off = normalizeGoogleWorkspaceOptions({ services: ["gmail"], access: "readwrite" });
    expect(off).not.toHaveProperty(GMAIL_MAILBOX.option);
    expect(googleWorkspaceScopes(off)).not.toContain(GMAIL_MAILBOX.scope);

    const on = normalizeGoogleWorkspaceOptions({ services: ["gmail"], access: "readwrite", gmailMailbox: true });
    expect(googleWorkspaceScopes(on)).toContain(GMAIL_MAILBOX.scope);

    expect(() =>
      normalizeGoogleWorkspaceOptions({ services: ["calendar"], access: "readwrite", gmailMailbox: true }),
    ).toThrow(/needs Gmail/);
    // Read only is a promise that nothing is sent or deleted, and the inbox's scope does both.
    expect(() =>
      normalizeGoogleWorkspaceOptions({ services: ["gmail"], access: "readonly", gmailMailbox: true }),
    ).toThrow(/read and write access/);
    expect(
      googleWorkspaceScopes(normalizeGoogleWorkspaceOptions({ services: ["gmail"], access: "readonly" })),
    ).not.toContain("https://mail.google.com/");
  });

  it("gives the channel a short-lived token from a connection with the inbox option", async () => {
    const { adapter, projectBundle } = adapterHolding(bundleWith([GMAIL_MAILBOX.scope]));
    await expect(adapter.mailboxAccessToken?.({ connectionId: "item-1", forceRefresh: true })).resolves.toMatchObject({
      accessToken: "short-lived",
      expiresAt: 99,
    });
    expect(projectBundle).toHaveBeenCalledWith(expect.objectContaining({ forceRefresh: true }));
  });

  it("says to reconnect when the connection has no inbox option, in the words the channel parks on", async () => {
    const { adapter, projectBundle } = adapterHolding(bundleWith(["openid"]));
    await expect(adapter.mailboxAccessToken?.({ connectionId: "item-1" })).rejects.toThrow(/needs to be reconnected/);
    expect(projectBundle).not.toHaveBeenCalled();
  });

  it("says to reconnect when it is not a connection at all", async () => {
    const { adapter } = adapterHolding(bundleWith([GMAIL_MAILBOX.scope]), "credential-bundle");
    await expect(adapter.mailboxAccessToken?.({ connectionId: "item-1" })).rejects.toThrow(/needs to be reconnected/);
  });

  it("lets an email account name a Google connection, and still refuses any other adapter", () => {
    const auth = (adapter: string) => ({
      mode: "oauth2",
      provider: adapter,
      connectionRef: { source: "connection", provider: "player-one", adapter, id: "item-1" },
    });
    expect(EmailAuthConfigSchema.safeParse(auth("google-workspace")).success).toBe(true);
    expect(EmailAuthConfigSchema.safeParse(auth("microsoft-365")).success).toBe(true);
    expect(EmailAuthConfigSchema.safeParse(auth("dropbox")).success).toBe(false);
    expect(EmailAuthConfigSchema.safeParse({ ...auth("google-workspace"), provider: "microsoft-365" }).success).toBe(
      false,
    );
  });
});
