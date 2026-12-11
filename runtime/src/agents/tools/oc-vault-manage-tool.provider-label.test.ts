import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { closeVaultRuntimeForTests, getVaultService, setVaultRuntimeOptionsForTests } from "../../vault/runtime.js";
import type { VaultAuthorizationContext } from "../../vault/types.js";
import { invalidateSandboxCache } from "../sandbox/sandboxed-agents.js";
import { createOcVaultManageTool } from "./oc-vault-manage-tool.js";

/**
 * `oc_vault_manage` runs as the operator in the operator's own turn, so the Vault service cannot tell its update from
 * the operator's. The provider a Vault item is for links it to that provider's account where only attributed items
 * link (GitHub Copilot), so the tool never names or changes it: a prompt that has the agent relabel a git token as a
 * Copilot key would otherwise link the operator's plan to it (re-review of lane O, B).
 */

let root: string;
const saved: Record<string, string | undefined> = {};
const ENV = ["PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_STATE_DIR", "PLAYER_ONE_HOME"] as const;
const config = { agents: { list: [{ id: "main", default: true }] } };

const operator: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "operator-ui",
  consumer: "vault-ui",
  purpose: "test setup",
  operator: true,
};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "oc-vault-manage-provider-"));
  for (const key of ENV) {
    saved[key] = process.env[key];
  }
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(root, "1p.json");
  process.env.PLAYER_ONE_STATE_DIR = root;
  process.env.PLAYER_ONE_HOME = root;
  fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, JSON.stringify(config));
  invalidateSandboxCache();
  setVaultRuntimeOptionsForTests({
    dbPath: path.join(root, "vault.db"),
    keyProvider: new StaticVaultKeyProvider({
      activeKeyId: "test-key",
      keys: { "test-key": Buffer.alloc(32, 29) },
      protection: "memory",
    }),
  });
});

afterEach(() => {
  closeVaultRuntimeForTests();
  invalidateSandboxCache();
  for (const key of ENV) {
    if (saved[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = saved[key];
    }
  }
  fs.rmSync(root, { recursive: true, force: true });
});

type ToolResult = { content: Array<{ type: string; text: string }>; isError?: boolean };

async function update(id: string, provider?: string): Promise<ToolResult> {
  const tool = createOcVaultManageTool({
    agentId: "main",
    sessionKey: "operator-ui:vault",
    senderIsOwner: true,
    operatorUi: true,
    config: config as never,
  });
  return (await tool!.execute("t1", {
    action: "update",
    ref: { source: "vault", provider: "player-one", id },
    metadata: {
      kind: "api-key",
      title: "GitHub token for git",
      tags: [],
      aliases: [],
      ...(provider ? { provenance: { sourceType: "manual", provider } } : {}),
    },
  })) as ToolResult;
}

async function gitToken(provider?: string) {
  const service = await getVaultService();
  return await service.createItem(operator, {
    metadata: {
      kind: "api-key",
      title: "GitHub token for git",
      tags: [],
      aliases: [],
      ...(provider ? { provenance: { sourceType: "manual", provider } } : {}),
    },
    material: Buffer.from("fixture-material"),
  });
}

async function providerOf(id: string): Promise<string | undefined> {
  return (await (await getVaultService()).getManagedItem(operator, id)).metadata.provenance?.provider;
}

describe("oc_vault_manage update and the provider a Vault item is for", () => {
  it("never names one where the item named none", async () => {
    const item = await gitToken();
    const result = await update(item.id, "github-copilot");
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Accounts");
    expect(await providerOf(item.id)).toBeUndefined();
  });

  it("never changes one the item names", async () => {
    const item = await gitToken("github");
    const result = await update(item.id, "github-copilot");
    expect(result.isError).toBe(true);
    expect(await providerOf(item.id)).toBe("github");
  });

  it("still edits an item that keeps its provider, or drops it", async () => {
    const item = await gitToken("github");
    expect((await update(item.id, "github")).isError).not.toBe(true);
    expect(await providerOf(item.id)).toBe("github");
    expect((await update(item.id)).isError).not.toBe(true);
    expect(await providerOf(item.id)).toBeUndefined();
  });

  // An imported GH_TOKEN an earlier run labelled for GitHub Copilot is never promoted to look like a key typed on
  // Copilot's card or linked there, by its source or its exposure (re-review of lane O, B).
  it("never promotes an imported token to a card capture or a link, nor changes its exposure", async () => {
    const service = await getVaultService();
    const imported = await service.createItem(operator, {
      metadata: {
        kind: "api-key",
        title: "GitHub Copilot credential from GH_TOKEN (process environment)",
        tags: [],
        aliases: [],
        provenance: { sourceType: "process-env", sourceName: "GH_TOKEN", provider: "github-copilot" },
      },
      material: Buffer.from("fixture-material"),
    });
    const tool = createOcVaultManageTool({
      agentId: "main",
      sessionKey: "operator-ui:vault",
      senderIsOwner: true,
      operatorUi: true,
      config: config as never,
    });
    for (const change of [
      { provenance: { sourceType: "provider-ui-capture", provider: "github-copilot" } },
      { provenance: { sourceType: "provider-connect", provider: "github-copilot" } },
      { exposure: "secure-only", provenance: { sourceType: "process-env", provider: "github-copilot" } },
    ]) {
      const result = (await tool!.execute("t1", {
        action: "update",
        ref: { source: "vault", provider: "player-one", id: imported.id },
        metadata: { kind: "api-key", title: "GH_TOKEN", tags: [], aliases: [], ...change },
      })) as ToolResult;
      expect(result.isError, JSON.stringify(change)).toBe(true);
    }
    const after = await service.getManagedItem(operator, imported.id);
    expect(after.metadata.provenance?.sourceType).toBe("process-env");
    expect(after.metadata.exposure).toBe("legacy-exposed");
  });

  // T-ad5e3b2c7f11: the connection setups take a client secret only from an item the capture form wrote, so this tool
  // never makes an agent's import look like one, by its source or the capture's tags.
  it("never relabels an agent's import as typed into the capture form", async () => {
    const service = await getVaultService();
    const provenance = { sourceType: "agent-import", sourceId: "agent-import:project:p:agent:main:dropbox-app" };
    const imported = await service.createItem(operator, {
      metadata: { kind: "secret-text", title: "dropbox-app", tags: ["agent-import"], aliases: [], provenance },
      material: Buffer.from("fixture-material"),
    });
    const tool = createOcVaultManageTool({
      agentId: "main",
      sessionKey: "operator-ui:vault",
      senderIsOwner: true,
      operatorUi: true,
      config: config as never,
    });
    for (const [change, field] of [
      [{ provenance: { ...provenance, sourceType: "user-prompt" } }, "metadata.provenance.sourceType"],
      [{ tags: ["agent-import", "user-prompt", "user-supplied"], provenance }, "metadata.tags"],
    ] as const) {
      const result = (await tool!.execute("t1", {
        action: "update",
        ref: { source: "vault", provider: "player-one", id: imported.id },
        metadata: { kind: "secret-text", title: "dropbox-app", tags: ["agent-import"], aliases: [], ...change },
      })) as ToolResult;
      expect(result.isError, field).toBe(true);
      expect(JSON.parse(result.content[0]?.text ?? "{}")).toMatchObject({ field });
    }
    const after = await service.getManagedItem(operator, imported.id);
    expect(after.metadata.provenance?.sourceType).toBe("agent-import");
    expect(after.metadata.tags).toEqual(["agent-import"]);
  });

  it("returns invalid_request when retyping a multi-line item to a single-line kind", async () => {
    const service = await getVaultService();
    const key = await service.createItem(operator, {
      metadata: { kind: "private-key", title: "Synthetic PEM", tags: [], aliases: [] },
      material: Buffer.from("synthetic-line-1\nsynthetic-line-2\n"),
    });
    const result = await update(key.id);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]?.text ?? "{}")).toMatchObject({
      ok: false,
      error: "invalid_request",
      reason: "multiline_not_allowed",
    });
  });
});
