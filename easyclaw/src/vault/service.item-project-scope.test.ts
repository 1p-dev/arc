import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { VaultAccessDeniedError, VaultService } from "./service.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext } from "./types.js";

/**
 * #552. Vault authorization judges a caller by the grants that match the
 * Project the CALLER carries, never by the Project the item is filed under.
 * `authorizeVaultAction` accepted an `itemProjectId` option that was never
 * read, which advertised a per-item Project route that does not exist; these
 * pin the two operator capabilities that route would have broken had anyone
 * ever wired it up, so a future attempt to reintroduce it fails here first.
 *
 * Both cases put grant.projectId deliberately out of step with item.projectId,
 * which only an operator can do: `grantItem` denies it for everyone else
 * (service.ts, `cross_project_operator_required`).
 */
const operatorContext = (projectId: string): VaultAuthorizationContext => ({
  principalType: "operator",
  principalId: "operator-ui",
  projectId,
  consumer: "vault-ui",
  purpose: "operator vault management",
  operator: true,
});

const workerContext = (projectId: string): VaultAuthorizationContext => ({
  principalType: "agent",
  principalId: "worker-a",
  agentId: "worker-a",
  projectId,
  sessionKey: "worker-session",
  runtimeIdentity: "uid:22001",
  consumer: "provider:openai",
  purpose: "chat completion",
});

describe("vault authorization ignores the Project the item is filed under", () => {
  let service: VaultService;
  let itemId: string;

  beforeEach(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-item-project-scope-"));
    const store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 11) },
        protection: "memory",
      }),
    });
    service = new VaultService({ store });
    await service.initialize();
    // The item is filed under project-b and stays there for every case below.
    const item = await service.createItem(operatorContext("project-b"), {
      metadata: { kind: "api-key", title: "Billing key", tags: [], aliases: [] },
      material: new TextEncoder().encode("sk-test"),
    });
    expect(item.projectId).toBe("project-b");
    itemId = item.id;
  });

  it("honors an operator's grant to a Project other than the item's own", async () => {
    await service.grantItem(operatorContext("project-b"), {
      itemId,
      principalType: "project",
      principalId: "project-a",
      actions: ["discover", "use"],
    });
    const result = await service.checkItemAccess(workerContext("project-a"), {
      itemId,
      mode: "use",
    });
    expect(result.allowed).toBe(true);
  });

  it("honors an operator's global-scope grant in a Project other than the item's own", async () => {
    await service.grantItem(operatorContext("project-b"), {
      itemId,
      principalType: "agent",
      principalId: "worker-a",
      // `null` is the operator-only explicit global scope: every Project.
      projectId: null,
      actions: ["discover", "use"],
    });
    const result = await service.checkItemAccess(workerContext("project-a"), {
      itemId,
      mode: "use",
    });
    expect(result.allowed).toBe(true);
  });

  it("still denies discovery to a caller no grant reaches", async () => {
    await service.grantItem(operatorContext("project-b"), {
      itemId,
      principalType: "project",
      principalId: "project-a",
      actions: ["discover", "use"],
    });
    await expect(
      service.checkItemAccess(workerContext("project-c"), { itemId, mode: "use" }),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);
  });
});
