import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../plugin/src/conversation-modes.js", () => ({
  shouldUseSpeakBackMode: () => false,
  SPEAK_BACK_TOOL: "speak_back",
}));
import { redactSensitiveToolResult } from "../../easyclaw/src/agents/sensitive-tool-result";
import { StaticVaultKeyProvider } from "../../easyclaw/src/vault/key-provider";
import {
  closeVaultRuntimeForTests,
  getVaultService,
  setVaultRuntimeOptionsForTests,
} from "../../easyclaw/src/vault/runtime";
import { invalidateSandboxCache } from "../../plugin/src/agent-sandbox";
import { getEffectiveToolsConfig } from "../../plugin/src/prompt-config";
import { recordPluginTool } from "../../plugin/src/tool-registry";
import { createOcVaultManageTool } from "../../plugin/src/tools/oc-vault-manage";
import { createOcVaultTool } from "../../plugin/src/tools/oc-vault";
import { createVaultResolveTool } from "../../plugin/src/tools/vault-resolve";
import { resolveToolVisibility } from "../../plugin/src/tools-visibility";
import { vaultClear, vaultStore } from "../../plugin/src/vault";
import { createVaultAgentContext } from "../../plugin/src/vault-access";

type ToolResult = {
  content: Array<{ type: string; text: string }>;
  details?: Record<PropertyKey, unknown>;
  isError?: boolean;
};

function requireTool<T>(tool: T | null): T {
  if (!tool) throw new Error("Expected tool to be available");
  return tool;
}

function payload(result: ToolResult): Record<string, any> {
  return JSON.parse(result.content[0]?.text ?? "{}") as Record<string, any>;
}

describe("secure vault agent tools", () => {
  let root: string;
  let previousConfigPath: string | undefined;
  let config: Record<string, unknown>;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-tools-"));
    previousConfigPath = process.env.OPENCLAW_CONFIG_PATH;
    process.env.OPENCLAW_CONFIG_PATH = path.join(root, "openclaw.json");
    config = {
      agents: {
        list: [
          {
            id: "main",
            default: true,
            tools: { alsoAllow: ["oc_vault", "oc_vault_manage"] },
          },
          { id: "worker-a", tools: { alsoAllow: ["oc_vault"] } },
          {
            id: "jailed",
            sandbox: { mode: "all" },
            tools: { allow: ["oc_vault", "oc_vault_manage"] },
          },
          { id: "passthrough" },
        ],
      },
    };
    fs.writeFileSync(process.env.OPENCLAW_CONFIG_PATH, JSON.stringify(config));
    invalidateSandboxCache();
    setVaultRuntimeOptionsForTests({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 17) },
        protection: "memory",
      }),
    });
  });

  afterEach(() => {
    closeVaultRuntimeForTests();
    vaultClear();
    invalidateSandboxCache();
    if (previousConfigPath === undefined) delete process.env.OPENCLAW_CONFIG_PATH;
    else process.env.OPENCLAW_CONFIG_PATH = previousConfigPath;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const context = (agentId: string, senderIsOwner = false) => ({
    agentId,
    sessionKey: `agent:${agentId}:test:vault`,
    projectId: "project-a",
    senderIsOwner,
    config: config as any,
  });

  it("hard-excludes sandbox, passthrough and non-default management callers", () => {
    expect(createOcVaultTool(context("worker-a"))).not.toBeNull();
    expect(createOcVaultTool(context("jailed"))).toBeNull();
    expect(createOcVaultTool(context("passthrough"))).toBeNull();
    expect(createOcVaultManageTool(context("main", false))).toBeNull();
    expect(createOcVaultManageTool(context("worker-a", true))).toBeNull();
    expect(createOcVaultManageTool(context("main", true))).not.toBeNull();
  });

  it("keeps temporary user-prompt tokens reusable until explicit invalidation", async () => {
    const token = vaultStore("reusable-temporary-secret");
    const resolver = createVaultResolveTool();
    const first = (await resolver.execute("first", { token })) as ToolResult;
    const second = (await resolver.execute("second", { token, action: "resolve" })) as ToolResult;
    expect(payload(first).value).toBe("reusable-temporary-secret");
    expect(payload(second).value).toBe("reusable-temporary-secret");
    expect(JSON.stringify(redactSensitiveToolResult(first))).not.toContain(
      "reusable-temporary-secret",
    );

    expect(
      payload(
        (await resolver.execute("invalidate", { token, action: "invalidate" })) as ToolResult,
      ).invalidated,
    ).toBe(true);
    expect(
      payload((await resolver.execute("after", { token })) as ToolResult).error,
    ).toBe("expired_or_not_found");
  });

  it("creates, shares, searches and leases material without returning it", async () => {
    const secret = "not-present-in-safe-tool-results"; // secret-scan-ok
    const manage = requireTool(createOcVaultManageTool(context("main", true)));
    const status = payload((await manage.execute("status", { action: "status" })) as ToolResult);
    expect(status.status).toMatchObject({ state: "unlocked", itemCount: 0 });

    const createdResult = (await manage.execute("create", {
      action: "create",
      materialToken: vaultStore(secret), // secret-scan-ok
      metadata: {
        kind: "api-key",
        title: "OpenAI production key",
        description: "Primary chat provider credential",
        tags: ["llm", "production"],
        aliases: ["primary model key"],
        provenance: { sourceType: "operator" },
      },
    })) as ToolResult;
    const created = payload(createdResult);
    expect(created.ok).toBe(true);
    expect(created.item.ref).toMatchObject({ source: "vault", provider: "easy" });
    expect(created.item.projectId).toBe("project-a");
    expect(JSON.stringify(createdResult)).not.toContain(secret);

    const itemPage = payload(
      (await manage.execute("items", {
        action: "items",
        query: "primary chat",
        kind: "api-key",
        limit: 1,
      })) as ToolResult,
    );
    expect(itemPage).toMatchObject({
      ok: true,
      total: 1,
      items: [expect.objectContaining({ ref: created.item.ref })],
    });
    expect(itemPage.nextCursor).toBeUndefined();
    expect(JSON.stringify(itemPage)).not.toContain(secret);

    const notifyMain = vi.fn(async () => ({
      requestId: "vault-request-1",
      token: "request-token", // secret-scan-ok
      deduplicated: false,
    }));
    const worker = requireTool(createOcVaultTool(context("worker-a"), { notifyMain }));
    const privateSearch = payload(
      (await worker.execute("search-private", { action: "search", query: "OpenAI" })) as ToolResult,
    );
    expect(privateSearch.items).toEqual([
      expect.objectContaining({ ref: created.item.ref, title: "OpenAI production key" }),
    ]);

    const denied = payload(
      (await worker.execute("use-denied", {
        action: "get",
        ref: created.item.ref,
        mode: "use",
        consumer: "provider:test",
        purpose: "chat completion",
      })) as ToolResult,
    );
    expect(denied).toMatchObject({ error: "access_denied", canRequest: true });

    const requested = payload(
      (await worker.execute("request", {
        action: "request",
        ref: created.item.ref,
        mode: "use",
        consumer: "provider:test",
        purpose: "chat completion",
      })) as ToolResult,
    );
    expect(requested).toMatchObject({
      ok: true,
      status: "pending_main_approval",
      requestId: "vault-request-1",
      targetAgentId: "main",
    });
    expect(notifyMain).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "main",
        source: expect.objectContaining({ agentId: "worker-a" }),
      }),
    );
    expect(JSON.stringify(notifyMain.mock.calls)).not.toContain(secret);

    const grant = payload(
      (await manage.execute("grant", {
        action: "grant",
        ref: created.item.ref,
        principalType: "agent",
        principalId: "worker-a",
        actions: ["use", "read"],
      })) as ToolResult,
    );
    expect(grant.grant).toMatchObject({ principalId: "worker-a" });

    const alreadyGranted = payload(
      (await worker.execute("request-granted", {
        action: "request",
        ref: created.item.ref,
        mode: "use",
        consumer: "provider:test",
        purpose: "chat completion",
      })) as ToolResult,
    );
    expect(alreadyGranted).toMatchObject({ ok: true, status: "already_granted" });
    expect(notifyMain).toHaveBeenCalledTimes(1);

    const search = payload(
      (await worker.execute("search", {
        action: "search",
        query: "primary production",
        tags: ["llm"],
      })) as ToolResult,
    );
    expect(search.items).toEqual([
      expect.objectContaining({
        ref: created.item.ref,
        title: "OpenAI production key",
      }),
    ]);
    expect(JSON.stringify(search)).not.toContain(secret);

    const leased = payload(
      (await worker.execute("use", {
        action: "get",
        ref: created.item.ref,
        mode: "use",
        consumer: "provider:test",
        purpose: "chat completion",
      })) as ToolResult,
    );
    expect(leased).toMatchObject({ ok: true, mode: "use" });
    expect(leased.lease).toMatch(/^vault-lease:/);
    expect(JSON.stringify(leased)).not.toContain(secret);

    const service = await getVaultService();
    const authorization = createVaultAgentContext(context("worker-a"), {
      consumer: "provider:test",
      purpose: "chat completion",
    });
    await expect(service.consumeLease(leased.lease, authorization)).resolves.toEqual(
      Buffer.from(secret),
    );

    const readResult = (await worker.execute("read", {
      action: "get",
      ref: created.item.ref,
      mode: "read",
      purpose: "inspect credential",
    })) as ToolResult;
    expect(readResult.content[0]?.text).toBe(secret);
    expect(JSON.stringify(redactSensitiveToolResult(readResult))).not.toContain(secret);

    const grants = payload(
      (await manage.execute("grants", { action: "grants", ref: created.item.ref })) as ToolResult,
    );
    expect(grants.grants).toEqual([expect.objectContaining({ id: grant.grant.id })]);
    const itemDetails = payload(
      (await manage.execute("item", { action: "item", ref: created.item.ref })) as ToolResult,
    );
    expect(itemDetails.item).toMatchObject({
      ref: created.item.ref,
      projectId: "project-a",
    });
    const audit = payload(
      (await manage.execute("audit", { action: "audit", limit: 100 })) as ToolResult,
    );
    expect(audit.records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: "create" }),
        expect.objectContaining({ action: "grant" }),
        expect.objectContaining({ action: "get_use" }),
      ]),
    );
    expect(JSON.stringify(audit)).not.toContain(secret);
  });

  it("force-loads only the ordinary-agent surface, including over stale custom config", () => {
    const empty = { tools: { forceLoaded: [], hinted: [] } } as any;
    expect(getEffectiveToolsConfig(empty, "main", false).forceLoaded).toContain("oc_vault");
    expect(getEffectiveToolsConfig(empty, "worker-a", false).forceLoaded).toContain("oc_vault");

    const stale = {
      tools: { forceLoaded: ["oc_vault", "oc_vault_manage"], hinted: [] },
    } as any;
    expect(getEffectiveToolsConfig(stale, "jailed", true).forceLoaded).not.toContain("oc_vault");
    expect(getEffectiveToolsConfig(stale, "jailed", true).forceLoaded).not.toContain(
      "oc_vault_manage",
    );
    expect(getEffectiveToolsConfig(stale, "passthrough", false).forceLoaded).toEqual([]);

    recordPluginTool({
      name: "oc_vault",
      description: "Secure item access",
    });
    recordPluginTool({
      name: "oc_vault_manage",
      description: "Secure item administration",
      ownerOnly: true,
    });
    const workerVisibility = resolveToolVisibility(
      empty,
      "worker-a",
      "agent:worker-a:test:vault",
    );
    expect(workerVisibility.forceLoaded.map((entry) => entry.name)).toContain("oc_vault");
    expect(
      [
        ...workerVisibility.forceLoaded,
        ...workerVisibility.hinted,
        ...workerVisibility.discoverable,
      ].map((entry) => entry.name),
    ).not.toContain("oc_vault_manage");
    expect(resolveToolVisibility(empty, "main", "agent:main:test:vault").discoverable).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "oc_vault_manage" })]),
    );
  });
});
