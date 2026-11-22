import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VaultAuthorizationContext } from "../../vault/types.js";

/**
 * Security review of lane H, L7: the seeded harness agents are in every
 * project, and that must hand them no key shared with the project or with
 * every agent. Driven through the Vault tool a harness session's MCP serves
 * (`harnessSessionVaultTool`) against the real Vault, with `claude` a member
 * of the project its chat is in, beside an ordinary member who does get both
 * keys: so the test fails if membership ever counts for a harness.
 */

const held = vi.hoisted(() => ({ service: null as unknown }));
vi.mock("../../vault/runtime.js", () => ({ getVaultService: async () => held.service }));
// The ACP row the gateway writes when the chat opens.
vi.mock("../../acp/runtime/session-meta.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../acp/runtime/session-meta.js")>()),
  readAcpSessionEntry: () => ({ entry: { acp: { agent: "claude", cwd: "/home/node/.1p/workspaces/claude" } } }),
}));

const { harnessSessionVaultTool } = await import("./vault-tool.js");
const { joinEveryProject } = await import("../../agents/agent-harness/projects.js");
const { defaultAgentHarnessRow, setAgentHarness } = await import("../../agents/agent-harness/store.js");
const { closePlayerOneDb } = await import("../../player-one-db/database.js");
const { createProject, listProjectsForEntity, setSessionProjectId } = await import("../../projects/store.js");
const { StaticVaultKeyProvider } = await import("../../vault/key-provider.js");
const { VaultService } = await import("../../vault/service.js");
const { VaultStore } = await import("../../vault/store.js");

const SESSION = "agent:claude:acp:7c1d";
let scratch = "";
let savedStateDir: string | undefined;
let store: InstanceType<typeof VaultStore>;
let service: InstanceType<typeof VaultService>;

const operator = (projectId: string): VaultAuthorizationContext => ({
  principalType: "operator",
  principalId: "operator-ui",
  projectId,
  consumer: "vault-ui",
  purpose: "operator vault management",
  operator: true,
});

const member = (projectId: string): VaultAuthorizationContext => ({
  principalType: "agent",
  principalId: "general",
  agentId: "general",
  projectId,
  sessionKey: "agent:general:main",
  runtimeIdentity: "uid:22001",
  consumer: "agent-tool",
  purpose: "use a key",
});

function textOf(result: unknown): string {
  return JSON.stringify((result as { content?: unknown }).content ?? result);
}

beforeEach(async () => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "harness-vault-membership-"));
  savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = scratch;
  closePlayerOneDb();
  store = new VaultStore({
    dbPath: path.join(scratch, "vault.db"),
    keyProvider: new StaticVaultKeyProvider({
      activeKeyId: "test-key",
      keys: { "test-key": Buffer.alloc(32, 7) },
      protection: "memory",
    }),
  });
  service = new VaultService({ store });
  await service.initialize();
  held.service = service;
});

afterEach(() => {
  store.close();
  closePlayerOneDb();
  if (savedStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("a seeded harness agent in every project, at the Vault its session is served", () => {
  it("finds and gets neither a key shared with its project nor one shared with every agent", async () => {
    const testing = createProject({ name: "Testing" });
    await setAgentHarness(defaultAgentHarnessRow("claude", "claude"));
    joinEveryProject("claude");
    expect(listProjectsForEntity("agent", "claude").map((project) => project.id)).toContain(testing.id);
    setSessionProjectId(SESSION, testing.id);

    const make = async (title: string) => {
      const item = await service.createItem(operator(testing.id), {
        metadata: { kind: "api-key", title, tags: [], aliases: [] },
        material: Buffer.from(`${title} material`),
      });
      for (const grant of store.listGrants(item.id)) {
        await service.revokeGrant(operator(testing.id), grant.id);
      }
      return item;
    };
    const projectKey = await make("Project deploy token");
    const everyoneKey = await make("Everyone deploy token");
    await service.grantItem(operator(testing.id), {
      itemId: projectKey.id,
      principalType: "project",
      principalId: testing.id,
      projectId: testing.id,
      actions: ["discover", "use"],
    });
    await service.grantItem(operator(testing.id), {
      itemId: everyoneKey.id,
      principalType: "trusted-agents",
      actions: ["discover", "use"],
    });

    // The grants are live: an ordinary member of the project finds both.
    const found = (await service.searchPage(member(testing.id), { query: "deploy token" })).items.map(
      (item) => item.id,
    );
    expect(found.toSorted()).toEqual([projectKey.id, everyoneKey.id].toSorted());

    const tool = harnessSessionVaultTool({}, SESSION);
    expect(tool).not.toBeNull();
    const search = textOf(await tool?.execute("call-1", { action: "search", query: "deploy token" }));
    expect(search).not.toContain(projectKey.id);
    expect(search).not.toContain(everyoneKey.id);
    for (const item of [projectKey, everyoneKey]) {
      const asked = textOf(
        await tool?.execute("call-2", {
          action: "request",
          ref: { source: "vault", provider: "player-one", id: item.id },
          purpose: "deploy",
        }),
      );
      expect(asked).toContain("not_granted");
      expect(asked).not.toContain("file_ready");
    }
  });
});
