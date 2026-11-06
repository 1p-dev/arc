/**
 * The Connections page's path against a real Vault: the mocks elsewhere cannot
 * say whether Vault lets the page's caller use a secret the operator typed.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StaticVaultKeyProvider } from "../vault/key-provider.js";
import { VaultService } from "../vault/service.js";
import { VaultStore } from "../vault/store.js";
import { saveUserPromptVaultCredential } from "../vault/user-prompt-vault.js";
import { connectedMetadata, disconnectedMetadata } from "./byo-oauth/vault-items.js";
import { CLOUD_DRIVE_DESCRIPTORS } from "./cloud-drive/adapter.js";
import { intentStore } from "./cloud-drive/cloud-drive.test-helpers.js";
import { CONNECTIONS_PAGE_SESSION } from "./runtime.js";
import { createConnectionService } from "./service.js";

const PAGE_CALLER = { sessionKey: CONNECTIONS_PAGE_SESSION, agentId: "main" };
const OPERATOR = {
  principalType: "operator",
  principalId: "operator-ui",
  consumer: "test",
  purpose: "put a secret in Vault some other way",
  operator: true,
} as const;

describe("connecting from the Connections page, against a real Vault", () => {
  let root: string;
  let store: VaultStore;
  let vault: VaultService;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "connections-page-"));
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 11) },
        protection: "memory",
      }),
    });
    vault = new VaultService({ store });
    await vault.initialize();
  });

  afterEach(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const connections = () =>
    createConnectionService({
      callbackUrl: "https://tenant.example.test/connections/google-workspace/callback",
      deliver: vi.fn(),
      store: intentStore() as any,
      service: vault,
      env: { PLAYER_ONE_GATEWAY_PUBLIC_URL: "https://tenant.example.test" },
    }).runtime;

  /** What the page's capture does: the operator's secret, saved as main's, as a form card saves it. */
  const captureSecret = async (name = "dropbox-app") =>
    await saveUserPromptVaultCredential(
      {
        name,
        value: "dropbox-app-secret",
        agentId: "main",
        fieldId: "credentialRef",
        title: "Dropbox app client secret",
        kind: "credential-bundle",
        tags: ["dropbox", "oauth-client", "cloud-drive"],
      },
      { service: vault },
    );

  it("starts a connection from a secret the operator typed, and never gives it back", async () => {
    const saved = await captureSecret();
    const started = await connections().start({
      adapter: "dropbox",
      credentialRef: saved.ref,
      options: { clientId: "app-key" },
      caller: PAGE_CALLER,
    });
    const url = new URL(String(started.authorizationUrl));
    expect(url.origin + url.pathname).toBe("https://www.dropbox.com/oauth2/authorize");
    expect(url.searchParams.get("client_id")).toBe("app-key");
    expect(JSON.stringify(started)).not.toContain("dropbox-app-secret");
  });

  it("refuses a secret that did not come through capture", async () => {
    const item = await vault.createItem(OPERATOR, {
      metadata: { kind: "credential-bundle", title: "Pasted elsewhere", tags: ["dropbox"], aliases: [] } as any,
      material: Buffer.from("not-captured"),
      creator: { principalType: "agent", principalId: "main" },
      initialAccess: "creator",
    } as any);
    await vault.grantItem(OPERATOR, {
      itemId: item.id,
      principalType: "agent",
      principalId: "main",
      actions: ["discover", "use", "manage"],
    } as any);
    await expect(
      connections().start({
        adapter: "dropbox",
        credentialRef: { source: "vault", provider: "player-one", id: item.id },
        options: { clientId: "app-key" },
        caller: PAGE_CALLER,
      }),
    ).rejects.toThrow(/secure browser capture/);
  });

  describe("once an account is connected", () => {
    const dropbox = () => {
      const descriptor = CLOUD_DRIVE_DESCRIPTORS.find((entry) => entry.id === "dropbox");
      if (!descriptor) {
        throw new Error("no Dropbox descriptor");
      }
      return descriptor;
    };
    /** What a finished sign-in does to the secret's item: it becomes the connection, under the same name. */
    const signIn = async (itemId: string) => {
      const item = await vault.getManagedItem(OPERATOR, itemId);
      return await vault.replaceItem(OPERATOR, itemId, {
        metadata: connectedMetadata(dropbox(), item.metadata, "intent-1", "me@example.com"),
        material: Buffer.from("{}"),
      });
    };

    it("lists it, with who is signed in", async () => {
      const saved = await captureSecret();
      await signIn(saved.item.id);
      await expect(connections().list()).resolves.toEqual([
        expect.objectContaining({
          adapter: "dropbox",
          accountEmail: "me@example.com",
          gives: ["storage"],
          connectionRef: expect.objectContaining({ id: saved.item.id }),
        }),
      ]);
    });

    it("refuses a second secret under the same name, which is why a further account takes its own", async () => {
      const first = await captureSecret();
      await signIn(first.item.id);
      await expect(captureSecret()).rejects.toThrow(/kind/i);
      const second = await captureSecret("dropbox-app-2");
      expect(second.item.id).not.toBe(first.item.id);
      expect((await vault.getManagedItem(OPERATOR, first.item.id)).metadata.kind).toBe("oauth-bundle");
    });

    it("takes the plain name again after a disconnect, keeping one item", async () => {
      const first = await captureSecret();
      const connected = await signIn(first.item.id);
      await vault.replaceItem(OPERATOR, first.item.id, {
        metadata: disconnectedMetadata(dropbox(), connected.metadata),
        material: Buffer.from("client"),
      });
      const again = await captureSecret();
      expect(again.item.id).toBe(first.item.id);
      expect(again.rotated).toBe(true);
    });
  });

  it("does not list a saved client secret as a connection", async () => {
    await captureSecret();
    await expect(connections().list()).resolves.toEqual([]);
  });
});
