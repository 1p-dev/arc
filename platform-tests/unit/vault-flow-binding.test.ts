import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { StaticVaultKeyProvider } from "../../runtime/src/vault/key-provider.js";
import {
  closeVaultRuntimeForTests,
  getVaultService,
  setVaultRuntimeOptionsForTests,
} from "../../runtime/src/vault/runtime.js";
import { invalidateSandboxCache } from "../../runtime/src/agents/sandbox/sandboxed-agents.js";
import { createOcVaultTool } from "../../runtime/src/agents/tools/oc-vault-tool.js";
import { createVaultAgentContext, createVaultOperatorContext } from "../../runtime/src/vault/access.js";
import { vaultClear } from "../../runtime/src/vault/secret-transport.js";

type ToolResult = {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
};

function payload(result: ToolResult): Record<string, any> {
  return JSON.parse(result.content[0]?.text ?? "{}") as Record<string, any>;
}

function requireTool<T>(tool: T | null): T {
  if (!tool) throw new Error("Expected oc_vault to be available");
  return tool;
}

/**
 * Issue #731: a flow-only HTTP credential binding for a compiled, approval-gated
 * workflow answered `invalid_request` carrying a raw
 * `TypeError: Cannot read properties of undefined (reading 'type')`.
 *
 * The reporter's second attempt carried an HTTP header-injection policy, so the
 * shapes exercised here are the documented one plus the near-misses an agent
 * actually sends: `oc_vault`'s schema declares `injection` as a bare
 * `{ type: "object" }` and no bundled skill documents its members, so the
 * injection discriminator is the field most likely to arrive wrong.
 */
describe("oc_vault request: flow-only HTTP credential bindings (#731)", () => {
  let root: string;
  let previousConfigPath: string | undefined;
  let config: Record<string, unknown>;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-flow-binding-"));
    previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
    process.env.PLAYER_ONE_CONFIG_PATH = path.join(root, "1p.json");
    config = {
      agents: {
        list: [
          { id: "main", name: "Alice", default: true, tools: { alsoAllow: ["oc_vault"] } },
          { id: "compiler", name: "Ada", tools: { alsoAllow: ["oc_vault"] } },
        ],
      },
    };
    fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, JSON.stringify(config));
    invalidateSandboxCache();
    setVaultRuntimeOptionsForTests({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 19) },
        protection: "memory",
      }),
    });
  });

  afterEach(() => {
    closeVaultRuntimeForTests();
    vaultClear();
    invalidateSandboxCache();
    if (previousConfigPath === undefined) delete process.env.PLAYER_ONE_CONFIG_PATH;
    else process.env.PLAYER_ONE_CONFIG_PATH = previousConfigPath;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const context = (agentId: string, senderIsOwner = false, operatorUi = false) => ({
    agentId,
    sessionKey: `agent:${agentId}:test:vault`,
    workspaceDir: root,
    projectId: "project-a",
    senderIsOwner,
    operatorUi,
    config: config as any,
  });

  /** The flow's own structured HTTP policy, minus the injection under test. */
  const flowPolicy = {
    protocol: "http" as const,
    transport: "structured" as const,
    scheme: "https" as const,
    host: "example.zendesk.com",
    port: 443,
    methods: ["POST"],
    pathPrefixes: ["/api/v2/tickets/"],
    envAliases: [],
    allowPrivateNetwork: false,
    allowSameOriginRedirects: false,
    maxRequestBytes: 1_048_576,
    maxResponseBytes: 4_194_304,
    responseMode: "full" as const,
  };

  /** Seed one item the compiling agent already holds a durable use assignment for. */
  async function seedGrantedItem(): Promise<{ source: "vault"; provider: "player-one"; id: string }> {
    const service = await getVaultService();
    const material = Buffer.from("zendesk-api-token-value", "utf8");
    const item = await service
      .createItem(
        createVaultAgentContext(context("main", true), {
          consumer: "test-seed",
          purpose: "seed a synthetic credential for the flow binding",
        }),
        {
          metadata: {
            kind: "api-key",
            title: "Zendesk write token",
            description: "Ticket comment credential",
            tags: ["support"],
            aliases: [],
            provenance: { sourceType: "operator" },
          },
          material,
        },
      )
      .finally(() => material.fill(0));
    await service.grantItem(
      createVaultOperatorContext(context("main", true, true), {
        consumer: "test-operator",
        purpose: "assign the credential to the compiling agent",
      }),
      {
        itemId: item.id,
        principalType: "agent",
        principalId: "compiler",
        projectId: "project-a",
        actions: ["discover", "use"],
      },
    );
    return { source: "vault", provider: "player-one", id: item.id };
  }

  it("mints the binding for the documented header injection", async () => {
    const ref = await seedGrantedItem();
    const tool = requireTool(createOcVaultTool(context("compiler")));

    const result = payload(
      (await tool.execute("flow-binding", {
        action: "request",
        ref,
        consumer: "flow:support:zendesk-notes",
        purpose: "add an approval-gated ticket note",
        policy: { ...flowPolicy, injection: { type: "header", name: "Authorization" } },
      })) as ToolResult,
    );

    expect(result).toMatchObject({
      ok: true,
      status: "already_granted",
      binding: expect.objectContaining({
        consumer: "flow:support:zendesk-notes",
        policy: expect.objectContaining({
          transport: "structured",
          injection: { type: "header", name: "Authorization" },
        }),
      }),
    });
  });

  it("names the field when the injection carries no type, instead of throwing a TypeError", async () => {
    const ref = await seedGrantedItem();
    const tool = requireTool(createOcVaultTool(context("compiler")));

    const result = payload(
      (await tool.execute("flow-binding-no-type", {
        action: "request",
        ref,
        consumer: "flow:support:zendesk-notes",
        purpose: "add an approval-gated ticket note",
        // The shape an agent sends when it reads "header injection" and no
        // documented member list: the discriminator is simply missing.
        policy: { ...flowPolicy, injection: { name: "Authorization" } },
      })) as ToolResult,
    );

    expect(result).toMatchObject({ ok: false, error: "invalid_request" });
    expect(result.errorName).not.toBe("TypeError");
    expect(result.message).not.toMatch(/Cannot read properties of undefined/u);
    expect(result.message).toMatch(/injection\.type/u);
    expect(result.message).toMatch(/header/u);
  });

  it("names the accepted injection types when the type is unknown", async () => {
    const ref = await seedGrantedItem();
    const tool = requireTool(createOcVaultTool(context("compiler")));

    const result = payload(
      (await tool.execute("flow-binding-unknown-type", {
        action: "request",
        ref,
        consumer: "flow:support:zendesk-notes",
        purpose: "add an approval-gated ticket note",
        policy: { ...flowPolicy, injection: { type: "api-key", name: "X-Api-Key" } },
      })) as ToolResult,
    );

    expect(result).toMatchObject({ ok: false, error: "invalid_request" });
    expect(result.errorName).not.toBe("TypeError");
    expect(result.message).toMatch(/injection\.type/u);
    expect(result.message).toMatch(/json-pointer/u);
  });

  it("names the missing member when a known injection type lacks its own field", async () => {
    const ref = await seedGrantedItem();
    const tool = requireTool(createOcVaultTool(context("compiler")));

    const result = payload(
      (await tool.execute("flow-binding-no-name", {
        action: "request",
        ref,
        consumer: "flow:support:zendesk-notes",
        purpose: "add an approval-gated ticket note",
        policy: { ...flowPolicy, injection: { type: "header" } },
      })) as ToolResult,
    );

    expect(result).toMatchObject({ ok: false, error: "invalid_request" });
    expect(result.errorName).not.toBe("TypeError");
    expect(result.message).not.toMatch(/Cannot read properties of undefined/u);
    expect(result.message).toMatch(/injection\.name/u);
  });

  it("names the missing HTTP policy members rather than the whole policy", async () => {
    const ref = await seedGrantedItem();
    const tool = requireTool(createOcVaultTool(context("compiler")));

    const { pathPrefixes: _dropped, ...withoutPathPrefixes } = flowPolicy;
    const result = payload(
      (await tool.execute("flow-binding-no-prefixes", {
        action: "request",
        ref,
        consumer: "flow:support:zendesk-notes",
        purpose: "add an approval-gated ticket note",
        policy: withoutPathPrefixes,
      })) as ToolResult,
    );

    expect(result).toMatchObject({ ok: false, error: "invalid_request" });
    expect(result.errorName).not.toBe("TypeError");
    expect(result.message).toMatch(/pathPrefixes, injection/u);
  });

  it("names the accepted protocols when the policy protocol is unknown", async () => {
    const ref = await seedGrantedItem();
    const tool = requireTool(createOcVaultTool(context("compiler")));

    const result = payload(
      (await tool.execute("flow-binding-bad-protocol", {
        action: "request",
        ref,
        consumer: "flow:support:zendesk-notes",
        purpose: "add an approval-gated ticket note",
        policy: { ...flowPolicy, protocol: "rest", injection: { type: "header", name: "Authorization" } },
      })) as ToolResult,
    );

    expect(result).toMatchObject({ ok: false, error: "invalid_request", reason: "missing_request_fields" });
    expect(result.message).toMatch(/policy\.protocol to be one of: command, http, ssh-sign/u);
  });

  // #769: the reporter's exact shape -- only the members the ticket listed, a
  // GET-only proxy policy with bearer injection, for a flow principal -- was
  // answered `missing_request_fields: request needs a valid policy` on builds
  // before 0.3.235. It mints, and the old sentence cannot come back.
  it("mints a GET-only proxy binding with bearer injection for a flow principal", async () => {
    const ref = await seedGrantedItem();
    const tool = requireTool(createOcVaultTool(context("compiler")));
    const consumer = "flow:0f8e7a52-1b2c-4d3e-9f40-5a6b7c8d9e0f:crm-refresh";

    const result = payload(
      (await tool.execute("flow-binding-get-proxy", {
        action: "request",
        ref,
        consumer,
        purpose: "refresh CRM contacts on the flow's schedule",
        policy: {
          protocol: "http",
          transport: "proxy",
          scheme: "https",
          host: "services.example.com",
          methods: ["GET"],
          pathPrefixes: ["/contacts/"],
          injection: { type: "bearer", header: "Authorization" },
        },
      })) as ToolResult,
    );

    expect(result.message ?? "").not.toMatch(/a valid policy/u);
    expect(result).toMatchObject({
      ok: true,
      status: "already_granted",
      binding: expect.objectContaining({
        consumer,
        policy: expect.objectContaining({
          transport: "proxy",
          methods: ["GET"],
          pathPrefixes: ["/contacts/"],
          injection: { type: "bearer", header: "Authorization" },
        }),
      }),
      execution: expect.objectContaining({ status: "vault_grant_validated" }),
    });
  });

  it("refuses the request without minting a binding when the injection is malformed", async () => {
    const ref = await seedGrantedItem();
    const tool = requireTool(createOcVaultTool(context("compiler")));

    const refused = payload(
      (await tool.execute("flow-binding-refused", {
        action: "request",
        ref,
        consumer: "flow:support:zendesk-notes",
        purpose: "add an approval-gated ticket note",
        policy: { ...flowPolicy, injection: { name: "Authorization" } },
      })) as ToolResult,
    );
    expect(refused).toMatchObject({ ok: false, error: "invalid_request" });

    const service = await getVaultService();
    const listBindings = async () =>
      service.listItemUseBindings(
        createVaultOperatorContext(context("main", true, true), {
          consumer: "test-operator",
          purpose: "inspect the bindings the refusal did or did not mint",
        }),
        ref.id,
      );
    expect(await listBindings()).toEqual([]);

    // Control: the same fixture does mint a binding for the documented shape,
    // so the empty list above is a refusal and not an unwritable store.
    const accepted = payload(
      (await tool.execute("flow-binding-control", {
        action: "request",
        ref,
        consumer: "flow:support:zendesk-notes",
        purpose: "add an approval-gated ticket note",
        policy: { ...flowPolicy, injection: { type: "header", name: "Authorization" } },
      })) as ToolResult,
    );
    expect(accepted).toMatchObject({ ok: true });
    expect(await listBindings()).toHaveLength(1);
  });
});
