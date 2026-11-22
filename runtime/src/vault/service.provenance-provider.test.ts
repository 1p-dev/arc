/**
 * The provider a Vault item is for is the operator's to name (re-review of lane O, B). It is what links the item to
 * that provider's account where only attributed items link (GitHub Copilot), so an agent that could relabel a git
 * token as a Copilot key could link it. Real store on a temp directory; the agent context is the shape
 * `createVaultAgentContext` produces, and the agent made the item, so it holds manage.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { newlyNamedProvider } from "./provenance.js";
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

const agent: VaultAuthorizationContext = {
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
};

const gitToken = (provider?: string): VaultItemMetadata => ({
  kind: "api-key",
  title: "GitHub token for git",
  tags: [],
  aliases: [],
  ...(provider ? { provenance: { sourceType: "manual", provider } } : {}),
});

let root: string;
let store: VaultStore;
let service: VaultService;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-provenance-provider-"));
  store = new VaultStore({
    dbPath: path.join(root, "vault.db"),
    keyProvider: new StaticVaultKeyProvider({
      activeKeyId: "test-key",
      keys: { "test-key": Buffer.alloc(32, 13) },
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

describe("the provider a Vault item is for", () => {
  it("is never named by an agent where the item named none, by a metadata update or a replace", async () => {
    const item = await service.createItem(agent, { metadata: gitToken(), material: Buffer.from("v1") });
    expect(await denial(service.updateItemMetadata(agent, item.id, gitToken("github-copilot")))).toBe(
      "provenance_provider_fixed",
    );
    expect(
      await denial(
        service.replaceItem(agent, item.id, { metadata: gitToken("github-copilot"), material: Buffer.from("v2") }),
      ),
    ).toBe("provenance_provider_fixed");
    expect((await service.getManagedItem(operator, item.id)).metadata.provenance?.provider).toBeUndefined();
  });

  it("is never changed by an agent, in any spelling of the same move", async () => {
    const item = await service.createItem(agent, { metadata: gitToken("github"), material: Buffer.from("v1") });
    for (const provider of ["github-copilot", " github-copilot ", "GitHub-Copilot"]) {
      expect(await denial(service.updateItemMetadata(agent, item.id, gitToken(provider))), provider).toBe(
        "provenance_provider_fixed",
      );
    }
    expect((await service.getManagedItem(operator, item.id)).metadata.provenance?.provider).toBe("github");
  });

  it("stays as it was, or is dropped, by an agent's ordinary edits", async () => {
    const item = await service.createItem(agent, { metadata: gitToken("github"), material: Buffer.from("v1") });
    const retitled = await service.updateItemMetadata(agent, item.id, { ...gitToken("github"), title: "git token" });
    expect(retitled.metadata.provenance?.provider).toBe("github");
    const dropped = await service.updateItemMetadata(agent, item.id, gitToken());
    expect(dropped.metadata.provenance?.provider).toBeUndefined();
  });

  it("is named and changed by the operator", async () => {
    const item = await service.createItem(operator, { metadata: gitToken(), material: Buffer.from("v1") });
    const named = await service.updateItemMetadata(operator, item.id, gitToken("github-copilot"));
    expect(named.metadata.provenance?.provider).toBe("github-copilot");
  });

  it("reads as newly named only for a new or different provider", () => {
    expect(newlyNamedProvider(gitToken(), gitToken("github-copilot"))).toBe("github-copilot");
    expect(newlyNamedProvider(gitToken("github"), gitToken("github-copilot"))).toBe("github-copilot");
    expect(newlyNamedProvider(gitToken("github-copilot"), gitToken(" github-copilot "))).toBeUndefined();
    expect(newlyNamedProvider(gitToken("github-copilot"), gitToken())).toBeUndefined();
    expect(newlyNamedProvider(gitToken(), gitToken(" "))).toBeUndefined();
  });
});
