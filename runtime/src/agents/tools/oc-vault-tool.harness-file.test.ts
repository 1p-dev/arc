import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { VaultService } from "../../vault/service.js";
import { VaultStore } from "../../vault/store.js";
import type { VaultAuthorizationContext } from "../../vault/types.js";

const holder = vi.hoisted(() => ({ service: undefined as unknown }));
vi.mock("../../vault/runtime.js", () => ({
  getVaultService: async () => holder.service,
}));

import { createOcVaultTool } from "./oc-vault-tool.js";

/**
 * The agent's door to a harness's key file: `oc_vault access_request` with a
 * harness recipient and `access: "file"`. The two words go together, the
 * harness is named and never defaulted to the asker, and the request lands
 * for the operator like any other.
 */

const projectId = "project-a";
const config = { agents: { list: [{ id: "main", default: true }, { id: "worker-a" }] } };
const notifications: unknown[] = [];

function toolFor(agentId: string, acp?: { allowedAgents: string[] }) {
  const tool = createOcVaultTool(
    {
      agentId,
      sessionKey: `agent:${agentId}:main`,
      workspaceDir: "/tmp/workspace",
      projectId,
      config: { ...config, ...(acp ? { acp } : {}) },
    },
    {
      resolveProjectId: (value) => (value === projectId || value === "Site" ? projectId : undefined),
      notifyOperator: async (input) => {
        notifications.push(input);
        return { requestId: `notice-${notifications.length}`, deduplicated: false };
      },
    },
  );
  if (!tool) {
    throw new Error("the vault tool is not available to this agent");
  }
  return tool;
}

async function call(tool: ReturnType<typeof toolFor>, raw: Record<string, unknown>) {
  const result = await tool.execute("call-1", raw);
  const text = (result.content as Array<{ type: string; text?: string }>).find((part) => part.type === "text")?.text;
  return JSON.parse(text ?? "{}") as Record<string, unknown>;
}

describe("oc_vault access_request for a coding harness", () => {
  let root: string;
  let store: VaultStore;
  let itemId: string;
  const main: VaultAuthorizationContext = {
    principalType: "agent",
    principalId: "main",
    agentId: "main",
    projectId,
    sessionKey: "agent:main:main",
    runtimeIdentity: "uid:gateway",
    consumer: "agent-tool",
    purpose: "vault management",
    mainAgent: true,
  };

  beforeEach(async () => {
    notifications.length = 0;
    root = fs.mkdtempSync(path.join(os.tmpdir(), "oc-vault-harness-file-"));
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 9) },
        protection: "memory",
      }),
    });
    const service = new VaultService({ store });
    await service.initialize();
    holder.service = service;
    itemId = (
      await service.createItem(main, {
        metadata: { kind: "api-key", title: "Deploy token", tags: [], aliases: [] },
        material: Buffer.from("tool-test-secret"),
      })
    ).id;
  });

  afterEach(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const ref = () => ({ source: "vault", provider: "player-one", id: itemId });

  it("lets Main ask for a file for a harness, and tells the operator who can read it", async () => {
    const answer = await call(toolFor("main"), {
      action: "access_request",
      ref: ref(),
      access: "file",
      principalType: "harness",
      principalId: "claude",
      reason: "the release step publishes with it",
    });
    expect(answer).toMatchObject({
      ok: true,
      status: "pending_operator_approval",
      request: {
        target: { principalType: "harness", principalId: "claude", projectId },
        actions: ["discover", "use"],
        requester: { principalType: "agent", principalId: "main" },
      },
    });
    const question = (notifications[0] as { question: string }).question;
    expect(question).toContain("the harness agent claude");
    expect(question).toContain("a file of");
    expect(question).toContain("anything it runs can read");
    expect(JSON.stringify(answer)).not.toContain("tool-test-secret");
  });

  // Live on mai (2026-11-17): the result showed the asker only the request's actions, discover and use, and nothing
  // about a file, so the agent told the operator to "check that before you approve it". It now says what the card says.
  it("tells the asker in words that it asked for a file for the harness it named, and that the request gives it nothing", async () => {
    const answer = await call(toolFor("main"), {
      action: "access_request",
      ref: ref(),
      access: "file",
      principalType: "harness",
      principalId: "claude",
    });

    const asks = String(answer.asks);
    expect(answer.status).toBe("pending_operator_approval");
    expect(asks).toMatch(/^This request asks for a file for the harness agent claude in .+: “Deploy token”\. /u);
    expect(asks).toContain(
      "The harness can read the file, and so can anything it runs, for as long as the harness's session lasts. " +
        "The request gives you nothing: its actions, discover and use, are how the Vault gives the harness its file, and the grant is the harness's alone.",
    );
    // Said ahead of the actions it explains.
    const text = JSON.stringify(answer);
    expect(text.indexOf('"asks"')).toBeLessThan(text.indexOf('"actions"'));
  });

  it("names the harness and never takes the asker for it", async () => {
    const answer = await call(toolFor("main"), {
      action: "access_request",
      ref: ref(),
      access: "file",
      principalType: "harness",
    });
    expect(answer).toMatchObject({ ok: false, reason: "recipient_harness_not_found" });
    expect(store.listAccessRequests({ itemId })).toEqual([]);
  });

  it("keeps file for a harness and a harness for file", async () => {
    const tool = toolFor("main");
    await expect(
      call(tool, {
        action: "access_request",
        ref: ref(),
        access: "use",
        principalType: "harness",
        principalId: "claude",
      }),
    ).resolves.toMatchObject({ ok: false, reason: "file_access_is_for_a_harness" });
    await expect(
      call(tool, { action: "access_request", ref: ref(), access: "file", principalId: "worker-a" }),
    ).resolves.toMatchObject({ ok: false, reason: "file_access_is_for_a_harness" });
    await expect(
      call(tool, {
        action: "access_request",
        ref: ref(),
        access: "file",
        principalType: "project",
        principalId: projectId,
      }),
    ).resolves.toMatchObject({ ok: false, reason: "file_access_is_for_a_harness" });
    expect(store.listAccessRequests({ itemId })).toEqual([]);
  });

  it("lets an agent that owns an item share it with a harness, as it may with another agent, and no further", async () => {
    const service = holder.service as VaultService;
    const owner: VaultAuthorizationContext = {
      principalType: "agent",
      principalId: "worker-a",
      agentId: "worker-a",
      projectId,
      sessionKey: "agent:worker-a:main",
      runtimeIdentity: "uid:gateway",
      consumer: "agent-tool",
      purpose: "own item",
    };
    const owned = await service.createItem(owner, {
      metadata: { kind: "api-key", title: "Own token", tags: [], aliases: [] },
      material: Buffer.from("owned-material"),
    });
    const tool = toolFor("worker-a");

    const shared = await call(tool, {
      action: "share",
      ref: { source: "vault", provider: "player-one", id: owned.id },
      access: "file",
      principalType: "harness",
      principalId: "claude",
    });
    expect(shared).toMatchObject({
      ok: true,
      status: "shared",
      grant: { principalType: "harness", principalId: "claude", projectId, actions: ["discover", "use"] },
    });
    // Live on mai (2026-11-17): a share to a harness listed only discover and use, and said nothing about a file.
    // It now says it in the words a request for one has, ahead of the grant's actions.
    const shares = String(shared.shares);
    expect(shares.startsWith("You shared a file for the harness agent claude in ")).toBe(true);
    expect(shares).toContain(`: “Vault item ${owned.id.slice(0, 8)}”. `);
    expect(shares).toContain(
      "The harness can read the file, and so can anything it runs, for as long as the harness's session lasts. " +
        "The grant's actions, discover and use, are how the Vault gives the harness its file, and the grant is the harness's alone.",
    );
    const sharedText = JSON.stringify(shared);
    expect(sharedText.indexOf('"shares"')).toBeLessThan(sharedText.indexOf('"actions"'));
    expect(sharedText).not.toContain("owned-material");

    // An item the operator controls stays the operator's to share.
    const operator: VaultAuthorizationContext = {
      principalType: "operator",
      principalId: "operator-ui",
      projectId,
      consumer: "vault-ui",
      purpose: "operator",
      operator: true,
    };
    await service.setItemAccessMode(operator, owned.id, "operator-managed");
    const refused = await call(tool, {
      action: "share",
      ref: { source: "vault", provider: "player-one", id: owned.id },
      access: "file",
      principalType: "harness",
      principalId: "codex",
    });
    expect(refused.ok).toBe(false);
    expect(store.listGrants(owned.id).filter((grant) => grant.principalId === "codex")).toEqual([]);
  });

  it("refuses a harness the operator does not allow", async () => {
    const answer = await call(toolFor("main", { allowedAgents: ["codex"] }), {
      action: "access_request",
      ref: ref(),
      access: "file",
      principalType: "harness",
      principalId: "claude",
    });
    expect(answer).toMatchObject({ ok: false, reason: "recipient_harness_not_found" });
  });

  it("leaves another agent's ask for a harness to the item's sharers, as for any other recipient", async () => {
    const answer = await call(toolFor("worker-a"), {
      action: "access_request",
      ref: ref(),
      access: "file",
      principalType: "harness",
      principalId: "claude",
    });
    expect(answer.ok).toBe(false);
    expect(store.listAccessRequests({ itemId })).toEqual([]);
  });
});
