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
import { hasUserPromptCaptureSource, operatorOnlyMetadataChange } from "./provenance.js";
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

const gitToken = (provider?: string, sourceType = "manual"): VaultItemMetadata => ({
  kind: "api-key",
  title: "GitHub token for git",
  tags: [],
  aliases: [],
  ...(provider ? { provenance: { sourceType, provider } } : {}),
});

/** A GH_TOKEN an earlier environment import labelled for GitHub Copilot, as installations may hold one today. */
const importedGhToken = (): VaultItemMetadata => ({
  kind: "api-key",
  title: "GitHub Copilot credential from GH_TOKEN (process environment)",
  tags: ["migration", "provider", "github-copilot"],
  aliases: ["GH_TOKEN"],
  provenance: {
    sourceType: "process-env",
    sourceId: "process-env:GH_TOKEN",
    sourceName: "GH_TOKEN",
    provider: "github-copilot",
    consumers: ["provider:github-copilot"],
  },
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

  // Re-review of lane O, B: an agent must not promote an imported GH_TOKEN labelled for Copilot into what a key typed
  // on Copilot's card looks like, by its source or by its exposure.
  it("is never promoted by an agent to a card capture or a link on Accounts, nor its exposure changed", async () => {
    // The agent holds manage on it (it made it here; an import's grant would do the same).
    const item = await service.createItem(agent, { metadata: importedGhToken(), material: Buffer.from("v1") });
    const promoted = (sourceType: string): VaultItemMetadata => ({
      ...importedGhToken(),
      provenance: { ...importedGhToken().provenance!, sourceType },
    });
    expect(await denial(service.updateItemMetadata(agent, item.id, promoted("provider-ui-capture")))).toBe(
      "provenance_source_fixed",
    );
    expect(await denial(service.updateItemMetadata(agent, item.id, promoted("provider-connect")))).toBe(
      "provenance_source_fixed",
    );
    // Exposure, named or left to the default a new source would give it.
    expect(
      await denial(service.updateItemMetadata(agent, item.id, { ...importedGhToken(), exposure: "secure-only" })),
    ).toBe("provenance_exposure_fixed");
    expect(await denial(service.updateItemMetadata(agent, item.id, promoted("manual")))).toBe(
      "provenance_exposure_fixed",
    );
    const unchanged = await service.getManagedItem(operator, item.id);
    expect(unchanged.metadata.provenance?.sourceType).toBe("process-env");
    expect(unchanged.metadata.exposure).toBe("legacy-exposed");
    // A retitle that keeps where it came from is an agent's to make.
    const retitled = await service.updateItemMetadata(agent, item.id, { ...importedGhToken(), title: "GH_TOKEN" });
    expect(retitled.metadata.title).toBe("GH_TOKEN");
  });

  it("reads a change as the operator's only for a new provider, a provider's own source, or another exposure", () => {
    expect(operatorOnlyMetadataChange(gitToken(), gitToken("github-copilot"))).toBe("provider");
    expect(operatorOnlyMetadataChange(gitToken("github"), gitToken("github-copilot"))).toBe("provider");
    expect(operatorOnlyMetadataChange(gitToken("github-copilot"), gitToken(" github-copilot "))).toBeUndefined();
    expect(operatorOnlyMetadataChange(gitToken("github-copilot"), gitToken())).toBeUndefined();
    expect(operatorOnlyMetadataChange(gitToken(), gitToken(" "))).toBeUndefined();
    expect(
      operatorOnlyMetadataChange(gitToken("github-copilot"), gitToken("github-copilot", "provider-ui-capture")),
    ).toBe("source");
    expect(
      operatorOnlyMetadataChange(
        gitToken("github-copilot", "provider-connect"),
        gitToken("github-copilot", "provider-connect"),
      ),
    ).toBeUndefined();
    expect(operatorOnlyMetadataChange(importedGhToken(), { ...importedGhToken(), exposure: "secure-only" })).toBe(
      "exposure",
    );
  });
});

// T-ad5e3b2c7f11: the connection setups take a client secret only from an item whose provenance says it was typed into
// the secure browser form. That is only proof if an agent cannot write it, by the source or by the capture's tags.
describe("what says an item was typed into the capture form", () => {
  const agentImport = (overrides: Partial<VaultItemMetadata> = {}): VaultItemMetadata => ({
    kind: "secret-text",
    exposure: "secure-only",
    title: "dropbox-app",
    tags: ["agent-import", "dropbox"],
    aliases: [],
    provenance: {
      sourceType: "agent-import",
      sourceId: "agent-import:project:project-a:agent:worker-a:dropbox-app",
      consumers: ["worker-a"],
    },
    ...overrides,
  });
  const captured = (tags: string[] = ["user-prompt", "user-supplied", "dropbox"]): VaultItemMetadata => ({
    kind: "credential-bundle",
    exposure: "secure-only",
    title: "dropbox-app",
    tags,
    aliases: [],
    provenance: { sourceType: "user-prompt", sourceId: "user-prompt:project:project-a:dropbox-app" },
  });

  it("is never written by an agent: not the source, by an update or a replace, in any spelling", async () => {
    const item = await service.createItem(agent, { metadata: agentImport(), material: Buffer.from("v1") });
    for (const sourceType of ["user-prompt", " user-prompt "]) {
      const relabelled = agentImport({ provenance: { ...agentImport().provenance!, sourceType } });
      expect(await denial(service.updateItemMetadata(agent, item.id, relabelled)), sourceType).toBe(
        "provenance_source_fixed",
      );
      expect(
        await denial(service.replaceItem(agent, item.id, { metadata: relabelled, material: Buffer.from("v2") })),
      ).toBe("provenance_source_fixed");
    }
    expect((await service.getManagedItem(operator, item.id)).metadata.provenance?.sourceType).toBe("agent-import");
  });

  it("is never added by an agent as a capture tag on an item that is not a capture", async () => {
    const item = await service.createItem(agent, { metadata: agentImport(), material: Buffer.from("v1") });
    for (const tag of ["user-prompt", "user-supplied", " user-supplied "]) {
      const tagged = agentImport({ tags: [...agentImport().tags, tag] });
      expect(await denial(service.updateItemMetadata(agent, item.id, tagged)), tag).toBe("provenance_tag_fixed");
      expect(await denial(service.replaceItem(agent, item.id, { metadata: tagged, material: Buffer.from("v2") }))).toBe(
        "provenance_tag_fixed",
      );
    }
    expect((await service.getManagedItem(operator, item.id)).metadata.tags).toEqual(["agent-import", "dropbox"]);
    // Other tags stay the agent's to edit.
    const retagged = await service.updateItemMetadata(agent, item.id, agentImport({ tags: ["agent-import", "box"] }));
    expect(retagged.metadata.tags).toEqual(["agent-import", "box"]);
  });

  it("leaves a capture's own tags alone: an agent may keep, drop or restore them on a real capture", async () => {
    const item = await service.createItem(agent, { metadata: captured(), material: Buffer.from("v1") });
    const dropped = await service.updateItemMetadata(agent, item.id, captured(["dropbox"]));
    expect(dropped.metadata.tags).toEqual(["dropbox"]);
    const restored = await service.updateItemMetadata(agent, item.id, captured());
    expect(restored.metadata.tags).toEqual(["user-prompt", "user-supplied", "dropbox"]);
  });

  it("reads only the primary source, which the capture writes, never a listed source or a tag", () => {
    expect(hasUserPromptCaptureSource(captured())).toBe(true);
    expect(hasUserPromptCaptureSource(captured([]))).toBe(true);
    expect(hasUserPromptCaptureSource(agentImport({ tags: ["user-prompt", "user-supplied"] }))).toBe(false);
    expect(
      hasUserPromptCaptureSource(
        agentImport({
          provenance: {
            ...agentImport().provenance!,
            sources: [{ sourceType: "user-prompt", sourceId: "user-prompt:project:project-a:dropbox-app" }],
          },
        }),
      ),
    ).toBe(false);
    expect(operatorOnlyMetadataChange(agentImport(), agentImport({ tags: ["user-supplied"] }))).toBe("tag");
    expect(operatorOnlyMetadataChange(captured(["dropbox"]), captured())).toBeUndefined();
  });
});
