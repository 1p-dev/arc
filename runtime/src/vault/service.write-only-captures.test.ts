/**
 * Service-level invariants behind the user_prompt vault hardening (DECISIONS
 * 39): a replace keeps the kind unless an operator does it, and a secret
 * captured through a user_prompt field is never model-readable whatever its
 * kind. Real store on a temp directory; the agent contexts are the shapes
 * `createVaultAgentContext` produces.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { VaultAccessDeniedError, VaultService } from "./service.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext, VaultItemMetadata } from "./types.js";

const operator: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "operator-ui",
  projectId: "project-a",
  consumer: "vault-ui",
  purpose: "operator vault management",
  operator: true,
};

const worker = (overrides: Partial<VaultAuthorizationContext> = {}): VaultAuthorizationContext => ({
  principalType: "agent",
  principalId: "worker-a",
  agentId: "worker-a",
  projectId: "project-a",
  sessionKey: "worker-session",
  runtimeIdentity: "uid:22001",
  consumer: "oc_vault",
  purpose: "test",
  sandboxed: false,
  passthrough: false,
  ...overrides,
});

const metadata = (title: string, overrides: Partial<VaultItemMetadata> = {}): VaultItemMetadata => ({
  kind: "api-key",
  title,
  tags: [],
  aliases: [],
  ...overrides,
});

let root: string;
let store: VaultStore;
let service: VaultService;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-write-only-"));
  store = new VaultStore({
    dbPath: path.join(root, "vault.db"),
    keyProvider: new StaticVaultKeyProvider({
      activeKeyId: "test-key",
      keys: { "test-key": Buffer.alloc(32, 11) },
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

async function denial(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof VaultAccessDeniedError) {
      return error.reason;
    }
    throw error;
  }
  return undefined;
}

describe("a replace keeps the kind", () => {
  it("denies an agent that holds manage from changing the kind through replaceItem or updateItemMetadata", async () => {
    // The agent is the creator, so it holds discover/use/manage/share/delete.
    const item = await service.createItem(worker(), {
      metadata: metadata("Service key"),
      material: Buffer.from("v1"),
    });

    expect(
      await denial(
        service.replaceItem(worker(), item.id, {
          metadata: { ...item.metadata, kind: "secure-note" },
          material: Buffer.from("v2"),
        }),
      ),
    ).toBe("kind_change_denied");
    expect(
      await denial(service.updateItemMetadata(worker(), item.id, { ...item.metadata, kind: "password" })),
    ).toBe("kind_change_denied");

    const unchanged = await service.getManagedItem(operator, item.id);
    expect(unchanged.metadata.kind).toBe("api-key");
    expect(unchanged.currentVersion).toBe(1);

    // Controls on the same fixture: the same agent may rotate and retitle when the kind stays.
    const rotated = await service.replaceItem(worker(), item.id, {
      metadata: { ...item.metadata, title: "Service key (rotated)" },
      material: Buffer.from("v2"),
    });
    expect(rotated.currentVersion).toBe(2);
    expect(rotated.metadata.title).toBe("Service key (rotated)");
    const retitled = await service.updateItemMetadata(worker(), item.id, {
      ...rotated.metadata,
      description: "still an api-key",
    });
    expect(retitled.metadata.kind).toBe("api-key");
  });

  it("lets an operator change the kind (the connection flows turn a credential bundle into an OAuth bundle in place)", async () => {
    const item = await service.createItem(operator, {
      metadata: metadata("Client credentials", { kind: "credential-bundle" }),
      material: Buffer.from("client-secret"),
    });
    const connected = await service.replaceItem(operator, item.id, {
      metadata: { ...item.metadata, kind: "oauth-bundle" },
      material: Buffer.from("tokens"),
    });
    expect(connected.id).toBe(item.id);
    expect(connected.metadata.kind).toBe("oauth-bundle");
  });
});
