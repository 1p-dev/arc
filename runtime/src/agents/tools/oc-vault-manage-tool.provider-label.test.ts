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
});
