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
    expect(await denial(service.updateItemMetadata(worker(), item.id, { ...item.metadata, kind: "password" }))).toBe(
      "kind_change_denied",
    );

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

describe("a user_prompt capture is write-only for the model, whatever its kind", () => {
  const captured = (title: string, overrides: Partial<VaultItemMetadata> = {}): VaultItemMetadata =>
    metadata(title, {
      kind: "secure-note",
      provenance: { sourceType: "user-prompt", sourceId: `user-prompt:project:project-a:${title}`, sourceName: title },
      ...overrides,
    });

  it("gives neither the creator nor the project a read grant on a captured secure-note", async () => {
    const owned = await service.createItem(worker(), {
      metadata: captured("owned-note"),
      material: Buffer.from("note"),
    });
    const ownerGrant = (await service.listItemGrants(worker(), owned.id)).find(
      (grant) => grant.principalType === "agent" && grant.principalId === "worker-a",
    );
    expect(ownerGrant?.actions).toEqual(["discover", "use", "manage", "share", "delete"]);

    const shared = await service.createItem(operator, {
      metadata: captured("project-note"),
      material: Buffer.from("note"),
      initialAccess: "project",
    });
    const projectGrant = (await service.listItemGrants(operator, shared.id)).find(
      (grant) => grant.principalType === "project",
    );
    expect(projectGrant?.actions).toEqual(["discover", "use"]);

    // Control on the same fixture: an operator-created note still gives its project read.
    const plain = await service.createItem(operator, {
      metadata: metadata("plain-note", { kind: "secure-note" }),
      material: Buffer.from("note"),
      initialAccess: "project",
    });
    const plainProjectGrant = (await service.listItemGrants(operator, plain.id)).find(
      (grant) => grant.principalType === "project",
    );
    expect(plainProjectGrant?.actions).toEqual(["discover", "use", "read"]);
  });

  it("keeps the capture marker on the item for life, so a metadata edit cannot make it readable", async () => {
    const item = await service.createItem(operator, {
      metadata: captured("sticky-note"),
      material: Buffer.from("note"),
    });
    const stripped: VaultItemMetadata = { ...item.metadata, provenance: undefined };
    const relabelled: VaultItemMetadata = {
      ...item.metadata,
      provenance: { sourceType: "operator-ui", sourceId: "operator-ui:sticky-note" },
    };

    for (const next of [stripped, relabelled]) {
      expect(await denial(service.updateItemMetadata(operator, item.id, next))).toBe("capture_marker_required");
      expect(
        await denial(service.replaceItem(operator, item.id, { metadata: next, material: Buffer.from("v2") })),
      ).toBe("capture_marker_required");
    }
    expect((await service.getManagedItem(operator, item.id)).currentVersion).toBe(1);

    // Controls: an edit that keeps the marker goes through, by either route.
    const retitled = await service.updateItemMetadata(operator, item.id, {
      ...item.metadata,
      title: "Sticky (renamed)",
    });
    expect(retitled.metadata.provenance?.sourceType).toBe("user-prompt");
    const rotated = await service.replaceItem(operator, item.id, {
      metadata: { ...retitled.metadata, description: "rotated" },
      material: Buffer.from("v2"),
    });
    expect(rotated.currentVersion).toBe(3);
  });
});
