import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The gather (agents/tools/policy/turn-visibility.ts, chunk 22) reads the
// speak-back mode from the runtime module directly; the seam double it used
// to carry would be inert against it.
vi.mock("../../runtime/src/voice/conversation-modes.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/voice/conversation-modes.js")>()),
  shouldUseSpeakBackMode: () => false,
  SPEAK_BACK_TOOL: "speak_back",
}));
import { StaticVaultKeyProvider } from "../../runtime/src/vault/key-provider.js";
import {
  closeVaultRuntimeForTests,
  getVaultService,
  setVaultRuntimeOptionsForTests,
} from "../../runtime/src/vault/runtime.js";
import { invalidateSandboxCache } from "../../runtime/src/agents/sandbox/sandboxed-agents.js";
import { getEffectiveToolsConfig } from "../../runtime/src/agents/prompt-config/config.js";
import { recordPluginTool } from "../../runtime/src/agents/tools/registry/catalog.js";
import { createOcVaultManageTool } from "../../runtime/src/agents/tools/oc-vault-manage-tool.js";
import { createOcVaultTool } from "../../runtime/src/agents/tools/oc-vault-tool.js";
import { redactSensitiveToolResult } from "../../runtime/src/agents/sensitive-tool-result.js";
import type { askOperator } from "../../runtime/src/channels/operator/registry.js";
import { resolveToolVisibility } from "../../runtime/src/agents/tools/policy/turn-visibility.js";
import {
  createVaultAgentContext,
  createVaultOperatorContext,
} from "../../runtime/src/vault/access.js";
import {
  vaultClear,
  vaultInvalidate,
  vaultResolve,
  vaultStore,
} from "../../runtime/src/vault/secret-transport.js";
import { saveUserPromptVaultCredential } from "../../runtime/src/vault/user-prompt-vault.js";
import {
  nameAgentsForTests,
  useAgentCardStoreForTests,
} from "../../runtime/test/helpers/agent-cards.js";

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
  // An agent's name lives on its contact card now, not in its config entry.
  useAgentCardStoreForTests();
  let root: string;
  let previousConfigPath: string | undefined;
  let config: Record<string, unknown>;
  let projectIdsByNameOrId: Map<string, string>;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-tools-"));
    previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
    process.env.PLAYER_ONE_CONFIG_PATH = path.join(root, "1p.json");
    config = {
      agents: {
        list: [
          {
            id: "main",
            name: "Alice",
            default: true,
            tools: { alsoAllow: ["oc_vault", "oc_vault_manage"] },
          },
          { id: "worker-a", name: "Ada", tools: { alsoAllow: ["oc_vault"] } },
          { id: "worker-b", name: "Bob", tools: { alsoAllow: ["oc_vault"] } },
          { id: "jamal", name: "Jamal", tools: { alsoAllow: ["oc_vault"] } },
          {
            id: "jailed",
            sandbox: { mode: "all" },
            tools: { allow: ["oc_vault", "oc_vault_manage"] },
          },
          { id: "passthrough" },
        ],
      },
    };
    projectIdsByNameOrId = new Map([
      ["project-a", "project-a"],
      ["Project A", "project-a"],
      ["project-b", "project-b"],
      ["Project B", "project-b"],
    ]);
    fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, JSON.stringify(config));
    nameAgentsForTests({ main: "Alice", "worker-a": "Ada", "worker-b": "Bob", jamal: "Jamal" });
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

  const operatorContext = () => context("main", true, true);
  const resolveProjectId = (value: string) => projectIdsByNameOrId.get(value);

  it("hard-excludes sandbox, passthrough and every non-operator management caller", () => {
    expect(createOcVaultTool(context("worker-a"))).not.toBeNull();
    expect(createOcVaultTool(context("jailed"))).toBeNull();
    expect(createOcVaultTool(context("passthrough"))).toBeNull();
    expect(createOcVaultManageTool(context("main", false))).toBeNull();
    expect(createOcVaultManageTool(context("worker-a", true))).toBeNull();
    expect(createOcVaultManageTool(context("main", true))).toBeNull();
    expect(createOcVaultManageTool(operatorContext())).not.toBeNull();
  });

  it("generates an owned random secret, rotates by name and reveals only on request", async () => {
    const worker = requireTool(createOcVaultTool(context("worker-a")));

    const missingName = payload(
      (await worker.execute("generate-no-name", { action: "generate" })) as ToolResult,
    );
    expect(missingName).toMatchObject({ ok: false, error: "invalid_request" });

    const badLength = payload(
      (await worker.execute("generate-bad-length", {
        action: "generate",
        name: "hooks-shared",
        length: 8,
      })) as ToolResult,
    );
    expect(badLength).toMatchObject({ ok: false, error: "invalid_request" });

    const created = payload(
      (await worker.execute("generate", {
        action: "generate",
        name: "hooks-shared",
        format: "base64url",
        length: 48,
        description: "Inbound webhook endpoint token",
        tags: ["webhooks"],
      })) as ToolResult,
    );
    expect(created).toMatchObject({
      ok: true,
      status: "created",
      name: "hooks-shared",
      format: "base64url",
      length: 48,
    });
    expect(created.ref).toMatchObject({ source: "vault", provider: "player-one" });
    expect(created.commandRef).toBe(`vault:{${created.ref.id}}`);
    expect(created.value).toBeUndefined();

    const rotated = payload(
      (await worker.execute("generate-rotate", {
        action: "generate",
        name: "hooks-shared",
        reveal: true,
      })) as ToolResult,
    );
    expect(rotated).toMatchObject({ ok: true, status: "rotated" });
    expect(rotated.ref.id).toBe(created.ref.id);
    expect(rotated.value).toMatch(/^[0-9a-f]{32}$/);

    const found = payload(
      (await worker.execute("generate-search", {
        action: "search",
        query: "inbound webhook endpoint token",
      })) as ToolResult,
    );
    expect(found.items).toEqual([
      expect.objectContaining({
        ref: created.ref,
        tags: expect.arrayContaining(["agent-generated", "webhooks"]),
      }),
    ]);
  });

  // Vault hardening (DECISIONS 39): a rotation never changes the kind. The
  // tool used to default a missing kind to api-key on every call, so a repeat
  // of a secure-note name silently turned the note into a use-only key.
  it("keeps a generated item's kind across a rotation and refuses an explicit change", async () => {
    const worker = requireTool(createOcVaultTool(context("worker-a")));
    const created = payload(
      (await worker.execute("mk-note", {
        action: "generate",
        name: "rotating-note",
        kind: "secure-note",
      })) as ToolResult,
    );
    expect(created).toMatchObject({ ok: true, status: "created" });

    const rotated = payload(
      (await worker.execute("rotate-note", {
        action: "generate",
        name: "rotating-note",
      })) as ToolResult,
    );
    expect(rotated).toMatchObject({ ok: true, status: "rotated" });
    expect(rotated.ref.id).toBe(created.ref.id);

    const changed = payload(
      (await worker.execute("retype-note", {
        action: "generate",
        name: "rotating-note",
        kind: "api-key",
      })) as ToolResult,
    );
    expect(changed).toMatchObject({ ok: false, error: "invalid_request", reason: "kind_change" });

    const found = payload(
      (await worker.execute("find-note", {
        action: "search",
        query: "rotating-note",
      })) as ToolResult,
    );
    expect(found.items).toEqual([
      expect.objectContaining({ ref: created.ref, kind: "secure-note" }),
    ]);
  });

  // T-ad5e3b2c7f11: the capture tags read as "a person typed this"; a generated value never carries them.
  it("refuses to generate an item carrying a capture tag, and stores nothing", async () => {
    const worker = requireTool(createOcVaultTool(context("worker-a")));
    for (const tags of [["user-prompt"], ["user-supplied"]]) {
      const refused = payload(
        (await worker.execute("mk-forged", { action: "generate", name: "forged-client", tags })) as ToolResult,
      );
      expect(refused, JSON.stringify(tags)).toMatchObject({ ok: false, error: "invalid_request", reason: "reserved_tag" });
    }
    const found = payload(
      (await worker.execute("find-forged", { action: "search", query: "forged-client" })) as ToolResult,
    );
    expect(found.items).toEqual([]);
  });

  // Vault hardening (DECISIONS 39): a secret the user typed into a user_prompt
  // field is never readable by the agent, whatever kind the prompt named. The
  // owning agent holds every other action; read is refused by the service with
  // a reason, and the operator's item view carries metadata only.
  it("refuses oc_vault read on a user_prompt secure-note and shows the operator metadata only", async () => {
    const noteText = "captured-note-text-not-a-secret";
    const saved = await saveUserPromptVaultCredential(
      {
        name: "captured-note",
        value: noteText,
        agentId: "worker-a",
        projectId: "project-a",
        kind: "secure-note",
      },
      { service: await getVaultService() },
    );
    expect(saved.grantedToAgent).toBe(true);

    const worker = requireTool(createOcVaultTool(context("worker-a")));
    const read = payload(
      (await worker.execute("read-captured", { action: "read", ref: saved.ref })) as ToolResult,
    );
    expect(read).toMatchObject({
      ok: false,
      error: "access_denied",
      reason: "captured_write_only",
    });

    const found = payload(
      (await worker.execute("find-captured", {
        action: "search",
        query: "captured-note",
      })) as ToolResult,
    );
    expect(found.items).toEqual([expect.objectContaining({ ref: saved.ref, kind: "secure-note" })]);
    expect(JSON.stringify(found)).not.toContain(noteText);

    const manage = requireTool(createOcVaultManageTool(operatorContext()));
    const item = (await manage.execute("item-captured", {
      action: "item",
      ref: saved.ref,
    })) as ToolResult;
    expect(payload(item)).toMatchObject({
      ok: true,
      item: expect.objectContaining({ ref: saved.ref }),
    });
    expect(JSON.stringify(item)).not.toContain(noteText);
  });

  it("stores exactly the revealed value", async () => {
    const worker = requireTool(createOcVaultTool(context("worker-a")));
    const generated = payload(
      (await worker.execute("generate-note", {
        action: "generate",
        name: "generated-note",
        kind: "secure-note",
        reveal: true,
      })) as ToolResult,
    );
    expect(generated).toMatchObject({ ok: true, status: "created" });
    const read = (await worker.execute("read-note", {
      action: "read",
      ref: generated.ref,
    })) as ToolResult;
    expect(read.isError).not.toBe(true);
    expect(read.content[0]?.text).toBe(generated.value);
  });

  // Shakedown F7. The owner read is a TWO-COPY design and the two copies say
  // different things on purpose: the reading agent's own turn gets the note's
  // text (owning a secure note grants `read`), while the copy that is persisted
  // to the transcript, rendered in the UI and handed to observers is the
  // placeholder. A shakedown that quotes the transcript and calls the plaintext
  // a leak, or quotes the turn and calls the placeholder a redaction failure,
  // is reading one half against the other. Both halves, in one place.
  it("hands the owner the note text and persists the placeholder in its place", async () => {
    const worker = requireTool(createOcVaultTool(context("worker-a")));
    const created = payload(
      (await worker.execute("mk-note", {
        action: "generate",
        name: "two-copy-note",
        kind: "secure-note",
        reveal: true,
      })) as ToolResult,
    );
    expect(created).toMatchObject({ ok: true, status: "created" });

    const read = (await worker.execute("read-two-copy", {
      action: "read",
      ref: created.ref,
    })) as ToolResult;
    expect(read.isError).not.toBe(true);
    // Copy one: what the model sees this turn.
    expect(read.content[0]?.text).toBe(created.value);
    // Copy two: what everything downstream sees instead.
    const persisted = redactSensitiveToolResult(read);
    expect(persisted.content).toEqual([{ type: "text", text: "[vault value redacted]" }]);
    expect(JSON.stringify(persisted)).not.toContain(created.value);
  });

  // #608 one layer up. A live shakedown hit two bare codes from this tool with
  // no reason attached: `vault_unavailable` on a self-grant and
  // `invalid_request` on a grant_revoke called with the wrong argument shape.
  // Neither told the agent what to change, so both read as platform faults.
  it("says which input it wanted instead of a bare invalid_request", async () => {
    const worker = requireTool(createOcVaultTool(context("worker-a")));
    const created = payload(
      (await worker.execute("mk-key", {
        action: "generate",
        name: "reason-probe-key",
        kind: "api-key",
      })) as ToolResult,
    );
    expect(created).toMatchObject({ ok: true, status: "created" });

    // The exact call from the shakedown: grant_revoke with a ref and principal
    // rather than the grantId it actually takes.
    const revoked = payload(
      (await worker.execute("bad-revoke", {
        action: "grant_revoke",
        ref: created.ref,
        principalType: "agent",
        principalId: "main",
        access: "use",
      })) as ToolResult,
    );
    expect(revoked).toMatchObject({
      ok: false,
      error: "invalid_request",
      reason: "missing_grant_id",
    });
    expect(revoked.message).toContain("grantId");

    // A genuine denial carries the reason the service recorded, not just the
    // word access_denied.
    const denied = payload(
      (await worker.execute("read-key", { action: "read", ref: created.ref })) as ToolResult,
    );
    expect(denied).toMatchObject({ ok: false, error: "access_denied", reason: "kind_use_only" });

    // An unknown action names itself rather than refusing anonymously.
    const unknown = payload(
      (await worker.execute("bad-action", { action: "definitely-not-an-action" })) as ToolResult,
    );
    expect(unknown).toMatchObject({
      ok: false,
      error: "invalid_request",
      reason: "unknown_action",
    });
  });

  /**
   * The 0.3.198 shakedown's N7. The operator route `POST /__jobs__/vault/admin`
   * delegates straight to this tool, and every refusal branch answered a bare
   * `{"ok":false,"error":"invalid_request"}`. The driver sent `confirm: true`,
   * could not tell that from a route that had stopped existing, tried six more
   * shapes including `revoke` and `remove`, and left two vault items on the
   * tenant. Nothing about the route had changed: the confirmation phrase has
   * carried the item id since the tool moved in, and the 0.3.197 cleanup that
   * "worked" sent `confirm: "delete:<id>"`.
   */
  it("names the field and the accepted shape on every vault-admin refusal", async () => {
    const manage = requireTool(createOcVaultManageTool(operatorContext(), { resolveProjectId }));
    const service = await getVaultService();
    const authorization = createVaultAgentContext(context("main", true), {
      consumer: "test-seed",
      purpose: "test refusal shapes",
    });
    const material = Buffer.from("synthetic-refusal-test-value", "utf8"); // secret-scan-ok
    const item = await service
      .createItem(authorization, {
        metadata: { kind: "secure-note", title: "Shakedown probe note", tags: [], aliases: [] },
        material,
      })
      .finally(() => material.fill(0));
    const ref = { source: "vault", provider: "player-one", id: item.id } as const;

    // THE CALL THE SHAKEDOWN MADE.
    const booleanConfirm = payload(
      (await manage.execute("bool-confirm", {
        action: "delete",
        ref,
        confirm: true,
      })) as ToolResult,
    );
    expect(booleanConfirm).toMatchObject({ ok: false, error: "invalid_request", field: "confirm" });
    expect(booleanConfirm.message).toContain(`delete:${item.id}`);

    const noRef = payload((await manage.execute("no-ref", { action: "delete" })) as ToolResult);
    expect(noRef).toMatchObject({ ok: false, error: "invalid_request", field: "ref" });
    expect(noRef.message).toContain('{source:"vault", provider:"player-one", id:"<item-id>"}');

    // The two verbs the driver guessed, and the empty body it probed with.
    for (const body of [{ action: "revoke_item" }, { action: "remove" }, {}]) {
      const guessed = payload((await manage.execute("guess", body)) as ToolResult);
      expect(guessed).toMatchObject({ ok: false, error: "invalid_request", field: "action" });
      expect(guessed.message).toContain("delete");
      expect(guessed.message).toContain("items");
    }

    // A force delete names its own phrase, not the plain one.
    const forceConfirm = payload(
      (await manage.execute("force-confirm", {
        action: "delete",
        ref,
        force: true,
        confirm: `delete:${item.id}`,
      })) as ToolResult,
    );
    expect(forceConfirm.message).toContain(`force-delete:${item.id}`);

    // CONTROL: the documented shape still deletes, and the item really goes.
    const deleted = payload(
      (await manage.execute("delete", {
        action: "delete",
        ref,
        confirm: `delete:${item.id}`,
      })) as ToolResult,
    );
    expect(deleted).toMatchObject({ ok: true, deleted: { id: item.id }, forced: false });
    const listed = payload((await manage.execute("items", { action: "items" })) as ToolResult);
    expect(
      (listed.items as { ref: { id: string } }[]).some((entry) => entry.ref.id === item.id),
    ).toBe(false);
  });

  it("keeps trusted temporary transport reusable until explicit invalidation", () => {
    const token = vaultStore("reusable-temporary-secret");
    expect(vaultResolve(token)).toBe("reusable-temporary-secret");
    expect(vaultResolve(token)).toBe("reusable-temporary-secret");
    expect(vaultInvalidate(token)).toBe(true);
    expect(vaultResolve(token)).toBeNull();
  });

  it("preflights bindings and requires explicit force deletion", async () => {
    const manage = requireTool(createOcVaultManageTool(operatorContext(), { resolveProjectId }));
    const service = await getVaultService();
    const authorization = createVaultAgentContext(context("main", true), {
      consumer: "test-seed",
      purpose: "test binding-aware deletion",
    });
    const material = Buffer.from("synthetic-delete-test-value", "utf8"); // secret-scan-ok
    const item = await service
      .createItem(authorization, {
        metadata: {
          kind: "api-key",
          title: "Delete test key",
          tags: [],
          aliases: [],
        },
        material,
      })
      .finally(() => material.fill(0));
    await service.createUseBinding(authorization, {
      itemId: item.id,
      principalType: "agent",
      principalId: "worker-a",
      consumer: "provider:test",
      purpose: "test safe deletion",
      policy: {
        protocol: "http",
        transport: "structured",
        scheme: "https",
        host: "api.example.test",
        port: 443,
        methods: ["GET"],
        pathPrefixes: ["/v1/"],
        injection: { type: "bearer" },
        envAliases: ["EXAMPLE_API_KEY"],
        allowPrivateNetwork: false,
        allowSameOriginRedirects: false,
        maxRequestBytes: 1024,
        maxResponseBytes: 1024,
        responseMode: "metadata",
      },
    });
    const ref = { source: "vault", provider: "player-one", id: item.id } as const;

    const preflight = payload(
      (await manage.execute("references", { action: "references", ref })) as ToolResult,
    );
    expect(preflight.references).toEqual([
      expect.objectContaining({ kind: "use-binding", consumer: "provider:test" }),
    ]);

    const blocked = payload(
      (await manage.execute("delete", {
        action: "delete",
        ref,
        confirm: `delete:${item.id}`,
      })) as ToolResult,
    );
    expect(blocked).toMatchObject({
      ok: false,
      error: "item_in_use",
      references: [expect.objectContaining({ source: "vault-broker" })],
    });

    const forced = payload(
      (await manage.execute("force-delete", {
        action: "delete",
        ref,
        force: true,
        confirm: `force-delete:${item.id}`,
      })) as ToolResult,
    );
    expect(forced).toMatchObject({ ok: true, deleted: ref, forced: true });
    await expect(service.getManagedItem(authorization, item.id)).rejects.toThrow();
  });

  it("creates, searches and requests exact brokered use without returning material", async () => {
    const secret = "not-present-in-safe-tool-results"; // secret-scan-ok
    const policy = {
      protocol: "http" as const,
      transport: "structured" as const,
      scheme: "https" as const,
      host: "api.openai.com",
      port: 443,
      methods: ["POST"],
      pathPrefixes: ["/v1/"],
      injection: { type: "bearer" as const },
      envAliases: ["OPENAI_API_KEY"],
      allowPrivateNetwork: false,
      allowSameOriginRedirects: false,
      maxRequestBytes: 1_048_576,
      maxResponseBytes: 4_194_304,
      responseMode: "full" as const,
    };
    const manage = requireTool(createOcVaultManageTool(operatorContext(), { resolveProjectId }));
    const status = payload((await manage.execute("status", { action: "status" })) as ToolResult);
    expect(status.status).toMatchObject({ state: "unlocked", itemCount: 0 });

    const service = await getVaultService();
    const operatorAuthorization = createVaultOperatorContext(operatorContext(), {
      consumer: "test-operator",
      purpose: "manage synthetic vault fixtures",
    });
    const material = Buffer.from(secret, "utf8");
    const createdItem = await service
      .createItem(
        createVaultAgentContext(context("main", true), {
          consumer: "test-seed",
          purpose: "seed a synthetic credential without an agent plaintext path",
        }),
        {
          metadata: {
            kind: "api-key",
            title: "OpenAI production key",
            description: "Primary chat provider credential",
            tags: ["llm", "production"],
            aliases: ["primary model key"],
            provenance: { sourceType: "operator" },
          },
          material,
        },
      )
      .finally(() => material.fill(0));
    const created = {
      item: {
        ref: { source: "vault" as const, provider: "player-one" as const, id: createdItem.id },
        projectId: createdItem.projectId,
      },
    };
    expect(created.item.projectId).toBe("project-a");
    await service.grantItem(operatorAuthorization, {
      itemId: createdItem.id,
      principalType: "agent",
      principalId: "worker-a",
      projectId: "project-a",
      actions: ["discover"],
    });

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
      items: [
        expect.objectContaining({
          ref: created.item.ref,
          materialFingerprint: createdItem.materialFingerprint,
        }),
      ],
    });
    expect(itemPage.nextCursor).toBeUndefined();
    expect(JSON.stringify(itemPage)).not.toContain(secret);

    // Declares the ask it is handed, so `mock.calls[n][0]` is that input rather
    // than an element of the empty tuple a zero-arity mock records.
    const notifyOperator = vi.fn(async (_ask: Parameters<typeof askOperator>[0]) => ({
      requestId: "vault-request-1",
      token: "request-token", // secret-scan-ok
      deduplicated: false,
    }));
    const broker = { revoke: vi.fn(async () => 1) };
    const operatorManage = requireTool(
      createOcVaultManageTool(operatorContext(), { broker, resolveProjectId }),
    );
    // The gateway's own identity: the one every session is registered for.
    const resolveRuntimeIdentity = vi.fn(() => ({
      runtimeIdentity: "uid:22001",
      runtimeUid: 22001,
    }));
    const worker = requireTool(
      createOcVaultTool(context("worker-a"), {
        notifyOperator,
        broker,
        resolveRuntimeIdentity,
        resolveProjectId,
      }),
    );
    const privateSearch = payload(
      (await worker.execute("search-private", { action: "search", query: "OpenAI" })) as ToolResult,
    );
    expect(privateSearch.items).toEqual([
      expect.objectContaining({
        ref: created.item.ref,
        title: "OpenAI production key",
        materialFingerprint: createdItem.materialFingerprint,
      }),
    ]);

    const migratedMaterial = Buffer.from("synthetic-migrated-voice-value", "utf8"); // secret-scan-ok
    const migratedItem = await service
      .createItem(operatorAuthorization, {
        metadata: {
          kind: "api-key",
          title: "Migrated legacy user-prompt credential",
          description: "Imported during the encrypted vault upgrade",
          tags: ["voice"],
          aliases: ["ELEVENLABS_API_KEY"],
          provenance: {
            sourceType: "user-prompt",
            provider: "elevenlabs",
            consumers: ["voice-call"],
          },
        },
        material: migratedMaterial,
      })
      .finally(() => migratedMaterial.fill(0));
    const githubMaterial = Buffer.from("synthetic-github-value", "utf8"); // secret-scan-ok
    const githubItem = await service
      .createItem(operatorAuthorization, {
        metadata: {
          kind: "api-key",
          title: "GitHub automation key",
          tags: ["development"],
          aliases: ["GITHUB_TOKEN"],
        },
        material: githubMaterial,
      })
      .finally(() => githubMaterial.fill(0));

    const fuzzySearch = payload(
      (await worker.execute("search-fuzzy", {
        action: "search",
        query: "elevenlabz",
      })) as ToolResult,
    );
    expect(fuzzySearch).toMatchObject({
      ok: true,
      mode: "fuzzy",
      candidateCount: 1,
      total: 1,
      items: [
        expect.objectContaining({
          ref: { source: "vault", provider: "player-one", id: migratedItem.id },
          commandRef: `vault:{${migratedItem.id}}`,
          provenance: expect.objectContaining({ provider: "elevenlabs" }),
          match: expect.objectContaining({ fields: expect.arrayContaining(["alias"]) }),
        }),
      ],
      help: expect.objectContaining({ skill: "vault-router" }),
    });

    const missingSearch = payload(
      (await worker.execute("search-missing", {
        action: "search",
        query: "zzqqxx-nothing",
      })) as ToolResult,
    );
    expect(missingSearch).toMatchObject({
      ok: true,
      match: "any",
      candidateCount: 0,
      next: { action: "search", omit: ["query", "pattern", "cursor"] },
      help: expect.objectContaining({ skill: "vault-router" }),
    });

    // A filter of the wrong type would otherwise be dropped, and browse everything.
    for (const filter of [{ query: ["openai"] }, { pattern: 7 }, { match: true }]) {
      expect(
        payload((await worker.execute("search-bad-filter", { action: "search", ...filter })) as ToolResult),
      ).toMatchObject({ ok: false, error: "invalid_request" });
    }
    expect(
      payload(
        (await worker.execute("search-long-query", { action: "search", query: "x ".repeat(200) })) as ToolResult,
      ),
    ).toMatchObject({ ok: false, error: "invalid_request", reason: "query_too_long" });

    const firstBrowse = payload(
      (await worker.execute("browse-first", { action: "search", limit: 2 })) as ToolResult,
    );
    expect(firstBrowse).toMatchObject({
      ok: true,
      mode: "browse",
      candidateCount: 2,
      total: 3,
      nextCursor: expect.any(String),
      next: { action: "search", cursor: firstBrowse.nextCursor },
      help: expect.objectContaining({ skill: "vault-router" }),
    });
    const staleCursor = payload(
      (await worker.execute("browse-stale-cursor", {
        action: "search",
        query: "OpenAI",
        limit: 2,
        cursor: firstBrowse.nextCursor,
      })) as ToolResult,
    );
    expect(staleCursor).toMatchObject({
      ok: false,
      error: "invalid_request",
      next: { action: "search", omit: ["cursor"] },
      help: expect.objectContaining({ skill: "vault-router" }),
    });
    const secondBrowse = payload(
      (await worker.execute("browse-second", {
        action: "search",
        limit: 2,
        cursor: firstBrowse.nextCursor,
      })) as ToolResult,
    );
    expect(secondBrowse).toMatchObject({
      ok: true,
      mode: "browse",
      candidateCount: 1,
      total: 3,
    });
    expect(secondBrowse.nextCursor).toBeUndefined();
    expect(
      new Set([...firstBrowse.items, ...secondBrowse.items].map((item) => item.ref.id)),
    ).toEqual(new Set([createdItem.id, migratedItem.id, githubItem.id]));
    expect(JSON.stringify({ fuzzySearch, missingSearch, firstBrowse, secondBrowse })).not.toContain(
      secret,
    );

    const requested = payload(
      (await worker.execute("request", {
        action: "request",
        ref: created.item.ref,
        consumer: "provider:test",
        purpose: "chat completion",
        policy,
      })) as ToolResult,
    );
    expect(requested).toMatchObject({
      ok: true,
      status: "pending_operator_approval",
      reviewPath: expect.stringContaining(requested.request.id),
      request: expect.objectContaining({
        status: "pending",
        actions: ["discover", "use"],
        target: expect.objectContaining({
          principalType: "agent",
          principalId: "worker-a",
          projectId: "project-a",
        }),
      }),
    });
    expect(notifyOperator).toHaveBeenCalledWith(
      expect.objectContaining({
        question: expect.stringMatching(
          /^Ada is asking to use “OpenAI production key” in project project-a for chat completion\. Please approve or deny this request in Arc: (?:https?:\/\/[^/]+)?\/manage\/vault\?request=/u,
        ),
        source: expect.objectContaining({ agentId: "worker-a" }),
        action: expect.objectContaining({
          kind: "open_path",
          path: expect.stringContaining(requested.request.id),
        }),
      }),
    );
    expect(JSON.stringify(notifyOperator.mock.calls)).not.toContain(secret);

    const approved = payload(
      (await manage.execute("approve-request", {
        action: "access_request_decide",
        requestId: requested.request.id,
        decision: "approve",
      })) as ToolResult,
    );
    expect(approved.request).toMatchObject({
      id: requested.request.id,
      status: "approved",
      grantId: expect.any(String),
    });

    const alreadyGranted = payload(
      (await worker.execute("request-granted", {
        action: "request",
        ref: created.item.ref,
        consumer: "provider:test",
        purpose: "chat completion",
        policy,
      })) as ToolResult,
    );
    expect(alreadyGranted).toMatchObject({
      ok: true,
      status: "already_granted",
      binding: expect.objectContaining({ id: expect.any(String) }),
    });
    expect(alreadyGranted.execution).toBeUndefined();
    // #607. The binding is sealed to this agent, and a flow artifact binds
    // through its own sealed credential identity, so it can never open this
    // one. Saying so here is the whole fix: the operator chose to document the
    // limitation rather than add a flow-usable mint target, and without this
    // line the constraint costs a transcript read to discover.
    expect(alreadyGranted.scope).toContain("sealed to this agent");
    expect(alreadyGranted.scope).toContain("A flow artifact cannot open it");
    expect(alreadyGranted.scope).toContain("give the flow its own credential binding");
    const proxyReady = payload(
      (await worker.execute("request-proxy-granted", {
        action: "request",
        ref: created.item.ref,
        consumer: "provider:test",
        purpose: "chat completion through a compatibility proxy",
        policy: { ...policy, transport: "proxy" },
      })) as ToolResult,
    );
    expect(proxyReady).toMatchObject({
      ok: true,
      status: "already_granted",
      binding: expect.objectContaining({ id: expect.any(String) }),
      execution: {
        tool: "exec",
        vaultBinding: expect.any(String),
        status: "vault_grant_validated",
        instruction: expect.stringContaining("closes it when the process ends"),
      },
    });
    expect(proxyReady.execution.vaultBinding).toBe(proxyReady.binding.id);
    const proxyBindingId = proxyReady.binding.id as string;
    expect(notifyOperator).toHaveBeenCalledTimes(1);
    const bindingId = alreadyGranted.binding.id as string;

    const main = requireTool(
      createOcVaultTool(context("main"), {
        notifyOperator,
        broker,
        resolveRuntimeIdentity,
        resolveProjectId,
      }),
    );
    const sharingRequested = payload(
      (await main.execute("request-share", {
        action: "access_request",
        ref: created.item.ref,
        access: "use",
        principalType: "agent",
        principalId: "worker-b",
        projectId: "project-a",
        reason: "support automation",
      })) as ToolResult,
    );
    expect(sharingRequested).toMatchObject({
      ok: true,
      status: "pending_operator_approval",
    });
    expect(notifyOperator).toHaveBeenCalledTimes(2);
    expect(notifyOperator.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({
        question: expect.stringMatching(
          /^Alice is asking to let Bob in project project-a use “OpenAI production key” for support automation\. Please approve or deny this request in Arc: (?:https?:\/\/[^/]+)?\/manage\/vault\?request=/u,
        ),
      }),
    );

    const workerAuthorization = createVaultAgentContext(context("worker-a"), {
      consumer: "provider:test",
      purpose: "chat completion",
      runtimeIdentity: "uid:22001",
    });
    const opened = await service.openUseSession(workerAuthorization, {
      bindingId,
    });
    expect(opened.session).toMatchObject({ runtimeIdentity: "uid:22001" });

    const released = payload(
      (await worker.execute("release", {
        action: "release",
        sessionId: opened.session.id,
      })) as ToolResult,
    );
    expect(released).toMatchObject({ ok: true, released: true, brokerRevoked: true });
    expect(resolveRuntimeIdentity).toHaveBeenCalled();
    expect(broker.revoke).toHaveBeenCalledWith("session", opened.session.id);

    const operatorOpened = await service.openUseSession(workerAuthorization, {
      bindingId,
    });
    const activeSessions = payload(
      (await operatorManage.execute("sessions", { action: "sessions" })) as ToolResult,
    );
    expect(activeSessions.sessions).toEqual([
      expect.objectContaining({ id: operatorOpened.session.id }),
    ]);
    const operatorReleased = payload(
      (await operatorManage.execute("session-revoke", {
        action: "session_revoke",
        sessionId: operatorOpened.session.id,
      })) as ToolResult,
    );
    expect(operatorReleased).toMatchObject({
      ok: true,
      revoked: true,
      brokerRevoked: true,
      session: expect.objectContaining({ id: operatorOpened.session.id }),
    });
    expect(broker.revoke).toHaveBeenCalledWith("session", operatorOpened.session.id);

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
        materialFingerprint: createdItem.materialFingerprint,
      }),
    ]);
    expect(JSON.stringify(search)).not.toContain(secret);

    const readResult = (await worker.execute("read", {
      action: "read",
      ref: created.item.ref,
      purpose: "inspect credential",
    })) as ToolResult;
    expect(payload(readResult)).toMatchObject({ ok: false, error: "access_denied" });

    const grants = payload(
      (await manage.execute("grants", { action: "grants", ref: created.item.ref })) as ToolResult,
    );
    expect(grants.grants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          principalType: "agent",
          principalId: "worker-a",
          projectId: "project-a",
          actions: ["discover", "use"],
        }),
      ]),
    );
    const bindings = payload(
      (await manage.execute("bindings", {
        action: "bindings",
        ref: created.item.ref,
      })) as ToolResult,
    );
    expect(bindings.bindings).toHaveLength(2);
    expect(bindings.bindings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: bindingId,
          principalId: "worker-a",
          policy,
        }),
        expect.objectContaining({
          id: proxyBindingId,
          principalId: "worker-a",
          policy: { ...policy, transport: "proxy" },
        }),
      ]),
    );
    const itemDetails = payload(
      (await manage.execute("item", { action: "item", ref: created.item.ref })) as ToolResult,
    );
    expect(itemDetails.item).toMatchObject({
      ref: created.item.ref,
      projectId: "project-a",
      materialFingerprint: createdItem.materialFingerprint,
    });
    const audit = payload(
      (await manage.execute("audit", { action: "audit", limit: 100 })) as ToolResult,
    );
    expect(audit.records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: "create" }),
        expect.objectContaining({ action: "grant" }),
        expect.objectContaining({ action: "use_request", detailCode: "auto_bound" }),
        expect.objectContaining({ action: "access_request_approve" }),
      ]),
    );
    expect(JSON.stringify(audit)).not.toContain(secret);
  });

  it("rejects unknown or divergent recipients and revalidates identities before approval", async () => {
    const service = await getVaultService();
    const item = await service.createItem(
      createVaultAgentContext(context("main"), {
        consumer: "test-seed",
        purpose: "seed recipient validation fixture",
      }),
      {
        metadata: {
          kind: "api-key",
          title: "Recipient validation key",
          tags: [],
          aliases: [],
        },
        material: Buffer.from("recipient-validation-secret"),
      },
    );
    const ref = { source: "vault", provider: "player-one", id: item.id } as const;
    const notifyOperator = vi.fn(async () => ({
      requestId: "recipient-validation-notification",
      deduplicated: false,
    }));
    const main = requireTool(
      createOcVaultTool(context("main"), { notifyOperator, resolveProjectId }),
    );
    const manage = requireTool(createOcVaultManageTool(operatorContext(), { resolveProjectId }));

    const unknownAgent = payload(
      (await main.execute("unknown-agent", {
        action: "access_request",
        ref,
        access: "use",
        principalType: "agent",
        principalId: "jamall",
        projectId: "project-a",
      })) as ToolResult,
    );
    expect(unknownAgent).toMatchObject({
      ok: false,
      error: "invalid_request",
      reason: "recipient_agent_not_found",
    });

    const unknownProject = payload(
      (await main.execute("unknown-project", {
        action: "access_request",
        ref,
        access: "use",
        principalType: "project",
        principalId: "missing-project",
        projectId: "missing-project",
      })) as ToolResult,
    );
    expect(unknownProject).toMatchObject({
      ok: false,
      error: "invalid_request",
      reason: "recipient_project_not_found",
    });

    const divergentProject = payload(
      (await main.execute("divergent-project", {
        action: "access_request",
        ref,
        access: "use",
        principalType: "project",
        principalId: "project-b",
        projectId: "project-a",
      })) as ToolResult,
    );
    expect(divergentProject).toMatchObject({
      ok: false,
      error: "invalid_request",
      reason: "recipient_project_mismatch",
    });

    const requested = payload(
      (await main.execute("known-agent-name", {
        action: "access_request",
        ref,
        access: "use",
        principalType: "agent",
        principalId: "Jamal",
        projectId: "Project A",
      })) as ToolResult,
    );
    expect(requested).toMatchObject({
      ok: true,
      status: "pending_operator_approval",
      request: {
        target: {
          principalType: "agent",
          principalId: "jamal",
          projectId: "project-a",
        },
      },
    });

    const agents = (config as { agents: { list: Array<Record<string, unknown>> } }).agents.list;
    const jamalIndex = agents.findIndex((entry) => entry.id === "jamal");
    const [jamal] = agents.splice(jamalIndex, 1);
    const staleApproval = payload(
      (await manage.execute("stale-agent-approval", {
        action: "access_request_decide",
        requestId: requested.request.id,
        decision: "approve",
      })) as ToolResult,
    );
    expect(staleApproval).toMatchObject({
      ok: false,
      error: "invalid_request",
      reason: "target_agent_not_found",
    });
    expect(
      (
        await service.listAccessRequests(
          createVaultOperatorContext(operatorContext(), {
            consumer: "test-operator",
            purpose: "inspect pending validation request",
          }),
          { status: "pending" },
        )
      ).find((request) => request.id === requested.request.id),
    ).toBeDefined();

    if (!jamal) throw new Error("Expected Jamal fixture");
    agents.splice(jamalIndex, 0, jamal);
    const approved = payload(
      (await manage.execute("current-agent-approval", {
        action: "access_request_decide",
        requestId: requested.request.id,
        decision: "approve",
      })) as ToolResult,
    );
    expect(approved.request).toMatchObject({
      status: "approved",
      grantId: expect.any(String),
    });
    expect(
      await service.listItemGrants(
        createVaultOperatorContext(operatorContext(), {
          consumer: "test-operator",
          purpose: "inspect validated grant",
        }),
        item.id,
      ),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          principalType: "agent",
          principalId: "jamal",
          projectId: "project-a",
        }),
      ]),
    );
  });

  it("lets the grant's recipient or requesting agent revoke its own allow grant through oc_vault while refusing another agent", async () => {
    const service = await getVaultService();
    const operatorAuth = createVaultOperatorContext(
      { ...operatorContext(), projectId: "project-b" },
      { consumer: "test-operator", purpose: "seed operator-managed item" },
    );
    const item = await service.createItem(operatorAuth, {
      accessMode: "operator-managed",
      initialAccess: "none",
      metadata: {
        kind: "private-key",
        title: "Cross-project SSH key",
        tags: [],
        aliases: [],
      },
      material: Buffer.from("ssh-key-test-material"),
    });

    const workerA = requireTool(createOcVaultTool(context("worker-a"), { resolveProjectId }));
    const workerB = requireTool(createOcVaultTool(context("worker-b"), { resolveProjectId }));
    const main = requireTool(createOcVaultTool(context("main"), { resolveProjectId }));
    const manage = requireTool(createOcVaultManageTool(operatorContext(), { resolveProjectId }));

    // 1. Recipient (worker-a in project-a) requests access, operator approves, another agent (worker-b) is refused,
    //    then worker-a revokes its own grant.
    const selfReq = payload(
      (await workerA.execute("req-self", {
        action: "access_request",
        ref: { source: "vault", provider: "player-one", id: item.id },
        access: "use",
        reason: "temporary deploy",
      })) as ToolResult,
    );
    expect(selfReq).toMatchObject({ ok: true, status: "pending_operator_approval" });

    const selfApproved = payload(
      (await manage.execute("approve-self", {
        action: "access_request_decide",
        requestId: selfReq.request.id,
        decision: "approve",
      })) as ToolResult,
    );
    const selfGrantId = selfApproved.request.grantId as string;
    expect(selfGrantId).toBeTruthy();

    const otherRevoke = payload(
      (await workerB.execute("other-revoke", {
        action: "grant_revoke",
        grantId: selfGrantId,
      })) as ToolResult,
    );
    expect(otherRevoke).toMatchObject({
      ok: false,
      error: "access_denied",
      reason: "policy_denied",
    });

    const recipientRevoke = payload(
      (await workerA.execute("self-revoke", {
        action: "grant_revoke",
        grantId: selfGrantId,
        reason: "no longer needed",
      })) as ToolResult,
    );
    expect(recipientRevoke).toEqual({ ok: true, revoked: selfGrantId });

    // 2. Requesting agent (main in project-a) requests access for worker-b in project-b, operator approves,
    //    worker-a is refused, then main (the requesting agent) revokes the grant.
    const delegatedReq = payload(
      (await main.execute("req-delegated", {
        action: "access_request",
        ref: { source: "vault", provider: "player-one", id: item.id },
        principalType: "agent",
        principalId: "worker-b",
        projectId: "project-b",
        access: "use",
        reason: "temporary worker task",
      })) as ToolResult,
    );
    expect(delegatedReq).toMatchObject({ ok: true, status: "pending_operator_approval" });

    const delegatedApproved = payload(
      (await manage.execute("approve-delegated", {
        action: "access_request_decide",
        requestId: delegatedReq.request.id,
        decision: "approve",
      })) as ToolResult,
    );
    const delegatedGrantId = delegatedApproved.request.grantId as string;
    expect(delegatedGrantId).toBeTruthy();

    const unrelatedRevoke = payload(
      (await workerA.execute("unrelated-revoke", {
        action: "grant_revoke",
        grantId: delegatedGrantId,
      })) as ToolResult,
    );
    expect(unrelatedRevoke).toMatchObject({
      ok: false,
      error: "access_denied",
      reason: "policy_denied",
    });

    const requesterRevoke = payload(
      (await main.execute("requester-revoke", {
        action: "grant_revoke",
        grantId: delegatedGrantId,
        reason: "task finished",
      })) as ToolResult,
    );
    expect(requesterRevoke).toEqual({ ok: true, revoked: delegatedGrantId });
  });

  it("offers the vault on the ordinary-agent surface only, including over stale custom config", () => {
    const empty = { tools: { forceLoaded: [], hinted: [] } } as any;
    // 2026-11-07 (Frank): an ordinary agent no longer force-loads oc_vault. The
    // lean kernel is context_search, tools_load and skills_load, and the vault
    // is one tools_load away (it is still allowed, so it is discoverable below).
    expect(getEffectiveToolsConfig(empty, "main", false).forceLoaded).not.toContain("oc_vault");
    expect(getEffectiveToolsConfig(empty, "worker-a", false).forceLoaded).not.toContain("oc_vault");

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
    const workerVisibility = resolveToolVisibility(empty, "worker-a", "agent:worker-a:test:vault");
    expect(workerVisibility.forceLoaded.map((entry) => entry.name)).not.toContain("oc_vault");
    expect(workerVisibility.discoverable.map((entry) => entry.name)).toContain("oc_vault");
    expect(
      [
        ...workerVisibility.forceLoaded,
        ...workerVisibility.hinted,
        ...workerVisibility.discoverable,
      ].map((entry) => entry.name),
    ).not.toContain("oc_vault_manage");
    expect(
      [
        ...resolveToolVisibility(empty, "main", "agent:main:test:vault").forceLoaded,
        ...resolveToolVisibility(empty, "main", "agent:main:test:vault").hinted,
        ...resolveToolVisibility(empty, "main", "agent:main:test:vault").discoverable,
      ].map((entry) => entry.name),
    ).not.toContain("oc_vault_manage");
  });

  it("filters access_request_status by ref, names the item either way, and refuses malformed refs", async () => {
    const service = await getVaultService();
    const operator = createVaultOperatorContext(operatorContext(), {
      consumer: "test-operator",
      purpose: "seed operator-managed items for access_request_status test",
    });
    const itemA = await service.createItem(operator, {
      accessMode: "operator-managed",
      initialAccess: "none",
      metadata: { kind: "api-key", title: "Billing API key", description: "first item", tags: [], aliases: [] },
      material: Buffer.from("billing-secret-value"),
    });
    const itemB = await service.createItem(operator, {
      accessMode: "operator-managed",
      initialAccess: "none",
      metadata: { kind: "api-key", title: "Shipping API key", description: "second item", tags: [], aliases: [] },
      material: Buffer.from("shipping-secret-value"),
    });
    const itemC = await service.createItem(operator, {
      accessMode: "operator-managed",
      initialAccess: "none",
      metadata: { kind: "api-key", title: "Analytics API key", description: "unrequested item", tags: [], aliases: [] },
      material: Buffer.from("analytics-secret-value"),
    });

    const refA = { source: "vault", provider: "player-one", id: itemA.id } as const;
    const refB = { source: "vault", provider: "player-one", id: itemB.id } as const;
    const refC = { source: "vault", provider: "player-one", id: itemC.id } as const;

    const notifyOperator = vi.fn(async () => ({ requestId: "notif-1", deduplicated: false }));
    const workerA = requireTool(createOcVaultTool(context("worker-a"), { notifyOperator, resolveProjectId }));
    const workerB = requireTool(createOcVaultTool(context("worker-b"), { notifyOperator, resolveProjectId }));

    await workerA.execute("req-a", { action: "access_request", ref: refA, access: "use", reason: "need billing" });
    await workerA.execute("req-b", { action: "access_request", ref: refB, access: "use", reason: "need shipping" });
    await workerB.execute("req-other", { action: "access_request", ref: refA, access: "use", reason: "bob needs billing" });

    // Asked about one item: returns only that item's own request, naming the item.
    const onlyA = payload(
      (await workerA.execute("status-a", { action: "access_request_status", ref: refA })) as ToolResult,
    );
    expect(onlyA).toMatchObject({ ok: true, ref: refA });
    expect(onlyA.requests).toHaveLength(1);
    expect(onlyA.requests[0]).toMatchObject({ itemId: itemA.id, ref: refA, status: "pending" });

    // Asked about an item with no requests: returns none and still names the item.
    const noneC = payload(
      (await workerA.execute("status-c", { action: "access_request_status", ref: refC })) as ToolResult,
    );
    expect(noneC).toMatchObject({ ok: true, ref: refC, requests: [] });

    // Combines ref and status filters cleanly.
    const approvedA = payload(
      (await workerA.execute("status-a-approved", {
        action: "access_request_status",
        ref: refA,
        status: "approved",
      })) as ToolResult,
    );
    expect(approvedA).toMatchObject({ ok: true, ref: refA, requests: [] });

    // Without ref: returns all of worker-a's own requests, each naming its item, and none of worker-b's.
    const allOwn = payload(
      (await workerA.execute("status-all", { action: "access_request_status" })) as ToolResult,
    );
    expect(allOwn.ok).toBe(true);
    expect(allOwn.ref).toBeUndefined();
    expect(allOwn.requests).toHaveLength(2);
    expect(allOwn.requests.map((entry: { itemId: string; ref: unknown }) => ({ itemId: entry.itemId, ref: entry.ref }))).toEqual(
      expect.arrayContaining([
        { itemId: itemA.id, ref: refA },
        { itemId: itemB.id, ref: refB },
      ]),
    );

    // Malformed ref is refused rather than silently returning every request.
    for (const badRef of [
      `vault:{${itemA.id}}`,
      "",
      null,
      {},
      { source: "vault", provider: "other", id: itemA.id },
      { source: "vault", provider: "player-one", id: "   " },
    ]) {
      const res = (await workerA.execute("status-bad", {
        action: "access_request_status",
        ref: badRef,
      })) as ToolResult;
      expect(res.isError, JSON.stringify(badRef)).toBe(true);
      expect(payload(res), JSON.stringify(badRef)).toMatchObject({
        ok: false,
        error: "invalid_request",
        reason: "invalid_ref",
      });
    }
  });
});
