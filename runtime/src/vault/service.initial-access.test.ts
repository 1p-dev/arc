import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { VaultService } from "./service.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext } from "./types.js";

const operatorContext = (): VaultAuthorizationContext => ({
  principalType: "operator",
  principalId: "operator-ui",
  projectId: "project-a",
  consumer: "vault-ui",
  purpose: "operator vault management",
  operator: true,
});

describe("vault item default initial access", () => {
  let root: string;
  let store: VaultStore;
  let service: VaultService;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-initial-access-"));
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 9) },
        protection: "memory",
      }),
    });
    service = new VaultService({ store });
    await service.initialize();
  });

  afterEach(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("defaults operator-created ordinary items to project access", async () => {
    const item = await service.createItem(operatorContext(), {
      metadata: {
        kind: "api-key",
        title: "Project API key",
        tags: ["custom"],
        aliases: ["project-key"],
      },
      material: Buffer.from("placeholder-value"),
    });

    const grants = store.listGrants(item.id);
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({
      principalType: "project",
      principalId: "project-a",
      projectId: "project-a",
      actions: ["discover", "use"],
    });
  });

  it("defaults operator-created oauth-bundle and oauth-client items to no project grant", async () => {
    const bundle = await service.createItem(operatorContext(), {
      metadata: {
        kind: "oauth-bundle",
        title: "Connected OAuth account",
        tags: ["google-workspace"],
        aliases: ["workspace-account"],
      },
      material: Buffer.from(JSON.stringify({ refreshToken: "placeholder-value" })),
    });
    expect(store.listGrants(bundle.id)).toEqual([]);

    const oauthClient = await service.createItem(operatorContext(), {
      metadata: {
        kind: "credential-bundle",
        title: "OAuth client configuration",
        tags: ["dropbox", "oauth-client"],
        aliases: ["dropbox-client"],
      },
      material: Buffer.from("placeholder-client"),
    });
    expect(store.listGrants(oauthClient.id)).toEqual([]);

    const mainAgent: VaultAuthorizationContext = {
      principalType: "agent",
      principalId: "main",
      agentId: "main",
      projectId: "project-a",
      consumer: "oc_vault",
      purpose: "check use access",
      mainAgent: true,
    };
    const otherAgent: VaultAuthorizationContext = {
      principalType: "agent",
      principalId: "worker",
      agentId: "worker",
      projectId: "project-a",
      consumer: "oc_vault",
      purpose: "check use access",
      mainAgent: false,
    };
    const flowPrincipal: VaultAuthorizationContext = {
      principalType: "agent",
      principalId: "flow:ws-1:sync",
      agentId: "flow:ws-1:sync",
      projectId: "project-a",
      consumer: "flow:ws-1:sync",
      purpose: "check use access",
      mainAgent: false,
    };

    for (const item of [bundle, oauthClient]) {
      await expect(service.checkItemAccess(mainAgent, { itemId: item.id, mode: "use" })).resolves.toMatchObject({
        allowed: false,
      });
      await expect(service.checkItemAccess(otherAgent, { itemId: item.id, mode: "use" })).rejects.toThrow();
      await expect(service.checkItemAccess(flowPrincipal, { itemId: item.id, mode: "use" })).rejects.toThrow();
    }
  });

  it("preserves existing grants when replacing an item value", async () => {
    const item = await service.createItem(operatorContext(), {
      metadata: {
        kind: "api-key",
        title: "Single-agent key",
        tags: [],
        aliases: ["single-agent-key"],
      },
      material: Buffer.from("initial-value"),
      initialAccess: "none",
    });
    await service.grantItem(operatorContext(), {
      itemId: item.id,
      principalType: "agent",
      principalId: "main",
      projectId: "project-a",
      actions: ["discover", "use"],
    });

    await service.replaceItem(operatorContext(), item.id, {
      metadata: item.metadata,
      material: Buffer.from("rotated-value"),
    });

    const grants = store.listGrants(item.id);
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({
      principalType: "agent",
      principalId: "main",
      projectId: "project-a",
    });
  });
});
