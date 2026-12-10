import { describe, expect, it, vi } from "vitest";
import { EmailAuthConfigSchema } from "../../extensions/email/src/config-schema.js";
import {
  GMAIL_MAILBOX,
  GMAIL_SEND_SCOPES,
  googleWorkspaceScopes,
  normalizeGoogleWorkspaceOptions,
} from "./google-workspace-config.js";
import { serializeGoogleWorkspaceOAuthBundle } from "./google-workspace-oauth.js";
import { createGoogleWorkspaceConnectionAdapter } from "./google-workspace.js";
import { createConnectionService } from "./service.js";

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
      resolveForIntegration: vi.fn(async () => Buffer.from(material)),
    } as never,
    accessTokenProjector: { projectBundle },
  });
  return { adapter, projectBundle };
};

describe("Gmail as an email inbox", () => {
  it("asks for the full mail scope only when turned on, and never without Gmail", () => {
    const off = normalizeGoogleWorkspaceOptions({ services: ["gmail"], access: "readwrite" });
    const explicitOff = normalizeGoogleWorkspaceOptions({
      services: ["gmail"],
      access: "readwrite",
      gmailSettings: false,
      gmailMailbox: false,
    });
    expect(explicitOff).toEqual(off);
    expect(off).not.toHaveProperty(GMAIL_MAILBOX.option);
    expect(googleWorkspaceScopes(off)).not.toContain(GMAIL_MAILBOX.scope);
    expect(
      normalizeGoogleWorkspaceOptions({
        services: ["calendar"],
        access: "readonly",
        gmailSettings: false,
        gmailMailbox: false,
      }),
    ).toEqual(normalizeGoogleWorkspaceOptions({ services: ["calendar"], access: "readonly" }));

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

  it("grants a send-purpose token for any send-capable Gmail scope without loosening mailbox (IMAP) checks", async () => {
    for (const scope of GMAIL_SEND_SCOPES) {
      const { adapter, projectBundle } = adapterHolding(bundleWith([scope]));
      await expect(
        adapter.mailboxAccessToken?.({ connectionId: "item-1", purpose: "send", forceRefresh: true }),
      ).resolves.toMatchObject({ accessToken: "short-lived", expiresAt: 99, scopes: [scope] });
      expect(projectBundle).toHaveBeenCalledWith(expect.objectContaining({ forceRefresh: true }));

      // Default (mailbox / IMAP) still demands https://mail.google.com/ only.
      if (scope !== GMAIL_MAILBOX.scope) {
        projectBundle.mockClear();
        await expect(adapter.mailboxAccessToken?.({ connectionId: "item-1" })).rejects.toThrow(
          /needs to be reconnected/,
        );
        await expect(adapter.mailboxAccessToken?.({ connectionId: "item-1", purpose: "mailbox" })).rejects.toThrow(
          /needs to be reconnected/,
        );
        expect(projectBundle).not.toHaveBeenCalled();
      }
    }
  });

  it("refuses a send-purpose token before projection when no send-capable scope is granted", async () => {
    for (const scopes of [
      ["openid"],
      ["https://www.googleapis.com/auth/gmail.readonly"],
      ["https://www.googleapis.com/auth/calendar"],
    ]) {
      const { adapter, projectBundle } = adapterHolding(bundleWith(scopes));
      await expect(adapter.mailboxAccessToken?.({ connectionId: "item-1", purpose: "send" })).rejects.toMatchObject({
        name: "ConnectionFailure",
        code: "missing_capability",
        message: expect.stringContaining("lacks permission to send"),
      });
      expect(projectBundle).not.toHaveBeenCalled();
    }
  });

  it("forwards purpose through ConnectionService.runtime.mailboxAccessToken and rejects invalid purposes", async () => {
    const material = bundleWith(["https://www.googleapis.com/auth/gmail.send"]);
    const item = {
      id: "item-1",
      status: "active",
      currentVersion: 1,
      metadata: { kind: "oauth-bundle", tags: [], aliases: [], provenance: { provider: "google-workspace" } },
    };
    const projectBundle = vi.fn(async () => ({ token: Buffer.from("short-lived"), expiresAt: 99 })); // secret-scan-ok: fixture
    const service = createConnectionService({
      callbackUrl: "https://tenant.example.test/oauth/google-workspace/callback",
      deliver: vi.fn(),
      store: {} as never,
      service: {
        getManagedItem: vi.fn(async () => item),
        resolveForIntegration: vi.fn(async () => Buffer.from(material)),
      } as never,
      accessTokenProjector: { projectBundle },
    });
    const connectionRef = {
      source: "connection" as const,
      provider: "player-one" as const,
      adapter: "google-workspace",
      id: "item-1",
    };
    await expect(service.runtime.mailboxAccessToken({ connectionRef, purpose: "send" })).resolves.toMatchObject({
      accessToken: "short-lived",
      expiresAt: 99,
    });
    await expect(service.runtime.mailboxAccessToken({ connectionRef })).rejects.toThrow(/needs to be reconnected/);
    await expect(service.runtime.mailboxAccessToken({ connectionRef, purpose: "bogus" as never })).rejects.toThrow(
      /purpose must be mailbox or send/,
    );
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

  it("rejects bad options or a missing callback URL on own-app start before any Vault call", async () => {
    const vaultSpy = {
      checkItemAccess: vi.fn(),
      getManagedItem: vi.fn(),
      grantItem: vi.fn(),
      resolveForIntegration: vi.fn(),
    };
    const caller = { agentId: "main", projectId: "project-1", sessionKey: "agent:main:test-chat" };
    const ref = { source: "vault" as const, provider: "player-one" as const, id: "google-client-1" };

    const adapter = createGoogleWorkspaceConnectionAdapter({
      callbackUrl: "https://tenant.example.test/oauth/google-workspace/callback",
      deliver: vi.fn(),
      store: {} as never,
      service: vaultSpy as never,
      connectionClients: [],
    });
    await expect(adapter.start({ credentialRef: ref, options: {}, caller })).rejects.toThrow(/service/iu);
    await expect(
      adapter.start({ credentialRef: ref, options: { services: ["not-a-service"] }, caller }),
    ).rejects.toThrow(/unsupported|service/iu);

    const noCallback = createGoogleWorkspaceConnectionAdapter({
      env: {},
      deliver: vi.fn(),
      store: {} as never,
      service: vaultSpy as never,
      connectionClients: [],
    });
    await expect(noCallback.start({ credentialRef: ref, options: { services: ["calendar"] }, caller })).rejects.toThrow(
      /https|callback|public/iu,
    );

    expect(vaultSpy.checkItemAccess).not.toHaveBeenCalled();
    expect(vaultSpy.getManagedItem).not.toHaveBeenCalled();
    expect(vaultSpy.grantItem).not.toHaveBeenCalled();
    expect(vaultSpy.resolveForIntegration).not.toHaveBeenCalled();
  });
});
