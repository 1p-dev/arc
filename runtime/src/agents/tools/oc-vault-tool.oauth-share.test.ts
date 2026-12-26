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

const projectId = "project-a";
const config = { agents: { list: [{ id: "main", default: true }, { id: "worker-a" }] } };
const notifications: unknown[] = [];

function toolFor(agentId: string) {
  const tool = createOcVaultTool(
    {
      agentId,
      sessionKey: `agent:${agentId}:main`,
      workspaceDir: "/tmp/workspace",
      projectId,
      config,
    },
    {
      resolveProjectId: (value) => (value === projectId ? projectId : undefined),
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

const operatorContext = (): VaultAuthorizationContext => ({
  principalType: "operator",
  principalId: "operator-ui",
  projectId,
  consumer: "vault-ui",
  purpose: "operator vault management",
  operator: true,
});

describe("oc_vault share routing for OAuth items", () => {
  let root: string;
  let store: VaultStore;
  let service: VaultService;

  beforeEach(async () => {
    notifications.length = 0;
    root = fs.mkdtempSync(path.join(os.tmpdir(), "oc-vault-oauth-share-"));
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 15) },
        protection: "memory",
      }),
    });
    service = new VaultService({ store });
    await service.initialize();
    holder.service = service;
  });

  afterEach(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("routes oc_vault share on an oauth-bundle to an operator approval request instead of writing a grant", async () => {
    const item = await service.createItem(operatorContext(), {
      metadata: {
        kind: "oauth-bundle",
        title: "Connected workspace account",
        tags: ["google-workspace"],
        aliases: ["workspace-account"],
      },
      material: Buffer.from(JSON.stringify({ refreshToken: "placeholder-value" })),
      creator: { principalType: "agent", principalId: "main", projectId },
      initialAccess: "creator",
    });

    const answer = await call(toolFor("main"), {
      action: "share",
      ref: { source: "vault", provider: "player-one", id: item.id },
      access: "use",
      principalType: "agent",
      principalId: "worker-a",
      reason: "Needs connected account access",
    });

    expect(answer).toMatchObject({
      ok: true,
      status: "pending_operator_approval",
      notificationRequestId: "notice-1",
    });
    expect(notifications).toHaveLength(1);
    expect(store.listGrants(item.id).filter((entry) => entry.principalId === "worker-a")).toEqual([]);
    expect(store.listAccessRequests({ itemId: item.id, status: "pending" })).toHaveLength(1);
  });

  it("keeps existing shares active, allows self-revoke, and explains operator review on third-party revoke", async () => {
    const item = await service.createItem(operatorContext(), {
      metadata: {
        kind: "oauth-bundle",
        title: "Connected workspace account",
        tags: ["google-workspace"],
        aliases: ["workspace-account"],
      },
      material: Buffer.from(JSON.stringify({ refreshToken: "placeholder-value" })),
      creator: { principalType: "agent", principalId: "main", projectId },
      initialAccess: "creator",
    });
    const workerGrant = await service.grantItem(operatorContext(), {
      itemId: item.id,
      principalType: "agent",
      principalId: "worker-a",
      projectId,
      actions: ["discover", "use"],
    });

    const refused = await call(toolFor("main"), {
      action: "grant_revoke",
      grantId: workerGrant.id,
    });
    expect(refused).toMatchObject({
      ok: false,
      error: "access_denied",
      reason: "operator_controlled",
    });
    expect(refused.next).toContain("Vault UI");
    expect(store.listGrants(item.id).some((entry) => entry.id === workerGrant.id)).toBe(true);

    const ownGrant = store
      .listGrants(item.id)
      .find((entry) => entry.principalType === "agent" && entry.principalId === "main");
    expect(ownGrant).toBeDefined();

    const selfRevoked = await call(toolFor("main"), {
      action: "grant_revoke",
      grantId: ownGrant!.id,
    });
    expect(selfRevoked).toMatchObject({ ok: true, revoked: ownGrant!.id });
    expect(store.listGrants(item.id).some((entry) => entry.id === ownGrant!.id)).toBe(false);
    expect(store.listGrants(item.id).some((entry) => entry.id === workerGrant.id)).toBe(true);
  });
});
