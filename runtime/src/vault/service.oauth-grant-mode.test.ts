import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { VaultAccessDeniedError, VaultService } from "./service.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext } from "./types.js";

const mainContext = (): VaultAuthorizationContext => ({
  principalType: "agent",
  principalId: "main",
  agentId: "main",
  projectId: "project-a",
  sessionKey: "main-session",
  runtimeIdentity: "uid:gateway",
  consumer: "agent-tool",
  purpose: "vault management",
  mainAgent: true,
});

const operatorContext = (): VaultAuthorizationContext => ({
  principalType: "operator",
  principalId: "operator-ui",
  projectId: "project-a",
  consumer: "vault-ui",
  purpose: "operator vault management",
  operator: true,
});

describe("vault OAuth item grant mode", () => {
  let root: string;
  let store: VaultStore;
  let service: VaultService;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-oauth-grant-mode-"));
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 7) },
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

  it("requires operator approval for non-operator grants and third-party revokes on oauth-bundle items", async () => {
    const item = await service.createItem(operatorContext(), {
      metadata: {
        kind: "oauth-bundle",
        title: "Connected workspace account",
        tags: ["google-workspace"],
        aliases: ["workspace-account"],
      },
      material: Buffer.from(JSON.stringify({ refreshToken: "placeholder-value" })),
      creator: { principalType: "agent", principalId: "main", projectId: "project-a" },
      initialAccess: "creator",
    });

    await expect(
      service.grantItem(mainContext(), {
        itemId: item.id,
        principalType: "agent",
        principalId: "worker-a",
        projectId: "project-a",
        actions: ["discover", "use"],
      }),
    ).rejects.toMatchObject({
      name: "VaultAccessDeniedError",
      reason: "oauth_operator_approval_required",
      detail: expect.stringContaining("access_request"),
    });

    await expect(
      service.grantItem(mainContext(), {
        itemId: item.id,
        principalType: "project",
        principalId: "project-a",
        projectId: "project-a",
        actions: ["discover", "use"],
      }),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);

    const request = await service.requestAccess(mainContext(), {
      itemId: item.id,
      target: { principalType: "agent", principalId: "worker-a", projectId: "project-a" },
      actions: ["discover", "use"],
      reason: "Needs connected account access",
    });
    expect(request.status).toBe("pending");

    const granted = await service.grantItem(operatorContext(), {
      itemId: item.id,
      principalType: "agent",
      principalId: "worker-a",
      projectId: "project-a",
      actions: ["discover", "use"],
    });

    // Existing shares keep working for their recipients.
    await expect(
      service.checkItemAccess(
        {
          principalType: "agent",
          principalId: "worker-a",
          agentId: "worker-a",
          projectId: "project-a",
          sessionKey: "worker-session",
          runtimeIdentity: "uid:22001",
          consumer: "agent-tool",
          purpose: "use connected account",
        },
        { itemId: item.id, mode: "use" },
      ),
    ).resolves.toMatchObject({ allowed: true });

    await expect(service.revokeGrant(mainContext(), granted.id)).rejects.toMatchObject({
      name: "VaultAccessDeniedError",
      reason: "operator_controlled",
      detail: expect.stringContaining("own allow grant"),
    });

    // Self-revoke of the agent's own allow grant remains permitted.
    const ownGrant = store
      .listGrants(item.id)
      .find((entry) => entry.principalType === "agent" && entry.principalId === "main");
    expect(ownGrant).toBeDefined();
    await expect(service.revokeGrant(mainContext(), ownGrant!.id)).resolves.toBeUndefined();
  });

  it("requires operator approval for non-operator grants on oauth-client tagged items while keeping ordinary items unchanged", async () => {
    const oauthClient = await service.createItem(operatorContext(), {
      metadata: {
        kind: "credential-bundle",
        title: "OAuth client credentials",
        tags: ["dropbox", "oauth-client"],
        aliases: ["dropbox-client"],
      },
      material: Buffer.from("placeholder-client"),
      creator: { principalType: "agent", principalId: "main", projectId: "project-a" },
      initialAccess: "creator",
    });

    await expect(
      service.grantItem(mainContext(), {
        itemId: oauthClient.id,
        principalType: "agent",
        principalId: "worker-a",
        projectId: "project-a",
        actions: ["discover", "use"],
      }),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);

    const apiKey = await service.createItem(operatorContext(), {
      metadata: {
        kind: "api-key",
        title: "Ordinary API key",
        tags: ["custom"],
        aliases: ["ordinary-key"],
      },
      material: Buffer.from("placeholder-key"),
      creator: { principalType: "agent", principalId: "main", projectId: "project-a" },
      initialAccess: "creator",
    });

    const shared = await service.grantItem(mainContext(), {
      itemId: apiKey.id,
      principalType: "agent",
      principalId: "worker-a",
      projectId: "project-a",
      actions: ["discover", "use"],
    });
    expect(shared.principalId).toBe("worker-a");
  });
});
