/**
 * The `vault-approval` callback: a Vault access request appears in the chat
 * that raised it, and the operator's decision comes back to that chat.
 *
 * The regressions worth pinning are the ones that would be silent. A session
 * key leaking into the public request envelope would ship an internal routing
 * identifier to agent tools and the Vault UI. A deduplicated repeat that kept
 * the first chat would resume the wrong conversation. An emitter failure that
 * propagated would let a transcript write fail an access request, or unwind a
 * decision the operator had already made and which is already durable.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildVaultApprovalEntryData,
  emitVaultApprovalRequested,
  registerVaultApprovalEmitters,
  vaultActorLabel,
  vaultApprovalEntryTextForTests,
  VAULT_APPROVAL_ENTRY_TYPE,
  VAULT_REQUEST_PENDING_TEXT,
  type VaultApprovalEntryEmitters,
} from "./approval-entries.js";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { describeBindingMismatch, VaultService } from "./service.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext, VaultItemMetadata } from "./types.js";

type Recorded = { call: "append" | "deliver"; params: Record<string, unknown> };

function recordingEmitters(onCall?: () => void): { emitters: VaultApprovalEntryEmitters; calls: Recorded[] } {
  const calls: Recorded[] = [];
  return {
    calls,
    emitters: {
      appendPassive: async (params) => {
        onCall?.();
        calls.push({ call: "append", params: params as unknown as Record<string, unknown> });
      },
      deliverTurn: async (params) => {
        onCall?.();
        calls.push({ call: "deliver", params: params as unknown as Record<string, unknown> });
      },
    },
  };
}

/** The service emits fire-and-forget, so let the microtask queue drain. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

const agentContext = (overrides: Partial<VaultAuthorizationContext> = {}): VaultAuthorizationContext => ({
  principalType: "agent",
  principalId: "worker-a",
  agentId: "worker-a",
  projectId: "project-a",
  sessionKey: "agent:worker-a:chat-1",
  runtimeIdentity: "uid:22001",
  consumer: "agent-tool",
  purpose: "call the billing API",
  ...overrides,
});

const ownerContext = (): VaultAuthorizationContext => ({
  principalType: "agent",
  principalId: "main",
  agentId: "main",
  projectId: "project-a",
  sessionKey: "agent:main:chat-owner",
  runtimeIdentity: "uid:gateway",
  consumer: "agent-tool",
  purpose: "vault management",
  mainAgent: true,
});

const operatorContext = (): VaultAuthorizationContext => ({
  principalType: "operator",
  principalId: "operator-ui",
  projectId: "project-a",
  consumer: "vault-ui",
  purpose: "operator vault management",
  operator: true,
});

const metadata = (title: string, overrides: Partial<VaultItemMetadata> = {}): VaultItemMetadata => ({
  kind: "api-key",
  title,
  tags: [],
  aliases: [],
  ...overrides,
});

describe("vault approval entry data", () => {
  const request = {
    id: "req-1",
    itemId: "item-1",
    requester: { principalType: "agent" as const, principalId: "worker-a", projectId: "project-a" },
    target: { principalType: "agent" as const, principalId: "worker-a", projectId: "project-a" },
    effect: "allow" as const,
    actions: ["discover" as const, "use" as const],
    status: "pending" as const,
    createdAt: 1,
    expiresAt: 2,
  };

  it("never carries a session key or any unknown field", () => {
    const data = buildVaultApprovalEntryData({
      event: "requested",
      request,
      itemName: "Billing API key",
      itemKind: "api-key",
    });
    expect(Object.keys(data).toSorted()).toEqual(
      [
        "actions",
        "effect",
        "event",
        "expiresAtMs",
        "itemKind",
        "itemName",
        "recipientLabel",
        "requestId",
        "requesterLabel",
        "reviewPath",
        "source",
      ].toSorted(),
    );
    expect(JSON.stringify(data)).not.toContain("sessionKey");
  });

  it("bounds a long reason so a durable transcript row stays small", () => {
    const data = buildVaultApprovalEntryData({
      event: "requested",
      request: { ...request, reason: "x".repeat(5000) },
      itemName: "y".repeat(5000),
      itemKind: "api-key",
    });
    expect(data.reason!.length).toBeLessThanOrEqual(300);
    expect(data.itemName.length).toBeLessThanOrEqual(120);
  });

  it("labels an agent with its project and a project by itself", () => {
    expect(vaultActorLabel({ principalType: "agent", principalId: "w", projectId: "p" })).toBe("w in p");
    expect(vaultActorLabel({ principalType: "project", principalId: "p", projectId: "p" })).toBe("p");
  });

  it("tells a resumed agent to carry on, not just that it was approved", () => {
    // A bare "Vault access approved: X" woke an agent on mai that then
    // answered NO_REPLY. The resumed turn exists to finish the blocked work,
    // so the text it starts from has to ask for that.
    const approved = buildVaultApprovalEntryData({
      event: "resolved",
      request,
      itemName: "Billing API key",
      itemKind: "api-key",
      decision: "approve",
    });
    const text = vaultApprovalEntryTextForTests(approved);
    expect(text).toContain("Use the item, finish the work that needed it");
    // Scoped to THIS item. A blanket ban would stop the agent asking for
    // credentials it legitimately needs in a later, unrelated task.
    expect(text).toContain("this item");
    expect(text).not.toMatch(/do not submit another access request/i);

    const denied = buildVaultApprovalEntryData({
      event: "resolved",
      request,
      itemName: "Billing API key",
      itemKind: "api-key",
      decision: "deny",
    });
    const deniedText = vaultApprovalEntryTextForTests(denied);
    expect(deniedText).toContain("NOT approved");
    expect(deniedText).toContain("this same request for this item");
    expect(deniedText).not.toMatch(/do not request it again\.?$/im);
  });

  it("tells a pending agent only that the request waits, the chat resumes and it need not poll", () => {
    // Frank, 2026-11-17: "you dont need to suggest to end your turn", "Say just
    // 'you do not need to poll'". The tool result's `next` is the same text.
    expect(VAULT_REQUEST_PENDING_TEXT).toBe(
      "The request is waiting for the operator in Arc. Arc resumes this chat when it is decided. You do not need to poll.",
    );
    const text = vaultApprovalEntryTextForTests(
      buildVaultApprovalEntryData({
        event: "requested",
        request,
        itemName: "Billing API key",
        itemKind: "api-key",
      }),
    );
    expect(text.split("\n")).toEqual([
      "Vault access requested for worker-a in project-a (discover, use).",
      "Item: Billing API key (api-key)",
      VAULT_REQUEST_PENDING_TEXT,
    ]);
    // Ending the turn or carrying on is the agent's to judge, and an agent told
    // where a card sits once said "shown above" when it was below.
    expect(text).not.toMatch(/turn|card|above|below|again/iu);
  });

  describe("the can-bill note", () => {
    const build = (overrides: {
      event?: "requested" | "resolved";
      actions?: Array<"discover" | "use" | "read">;
      effect?: "allow" | "deny";
      itemIsProviderKey?: boolean;
    }) =>
      buildVaultApprovalEntryData({
        event: overrides.event ?? "requested",
        request: {
          ...request,
          actions: overrides.actions ?? ["discover", "use"],
          effect: overrides.effect ?? "allow",
        },
        itemName: "OpenAI API key",
        itemKind: "api-key",
        ...(overrides.itemIsProviderKey === undefined ? {} : { itemIsProviderKey: overrides.itemIsProviderKey }),
        ...(overrides.event === "resolved" ? { decision: "approve" as const } : {}),
      });

    it("is set on a pending request to use a provider key", () => {
      expect(build({ itemIsProviderKey: true }).canBill).toBe(true);
    });

    it("is absent for read, for a block, for a decision and for a non-provider item", () => {
      expect(build({ itemIsProviderKey: true, actions: ["read"] })).not.toHaveProperty("canBill");
      expect(build({ itemIsProviderKey: true, effect: "deny" })).not.toHaveProperty("canBill");
      expect(build({ itemIsProviderKey: true, event: "resolved" })).not.toHaveProperty("canBill");
      expect(build({ itemIsProviderKey: false })).not.toHaveProperty("canBill");
      expect(build({})).not.toHaveProperty("canBill");
    });
  });

  describe("a file for a coding harness", () => {
    const harnessRequest = {
      ...request,
      target: { principalType: "harness" as const, principalId: "claude", projectId: "project-a" },
    };
    const build = (event: "requested" | "resolved", decision?: "approve" | "deny", itemIsProviderKey?: boolean) =>
      buildVaultApprovalEntryData({
        event,
        request: harnessRequest,
        itemName: "Deploy token",
        itemKind: "api-key",
        ...(decision ? { decision } : {}),
        ...(itemIsProviderKey === undefined ? {} : { itemIsProviderKey }),
      });

    it("says the request is for a file, on the request and on its decision, and on no other", () => {
      expect(build("requested").delivery).toBe("file");
      expect(build("resolved", "approve").delivery).toBe("file");
      expect(
        buildVaultApprovalEntryData({ event: "requested", request, itemName: "k", itemKind: "api-key" }),
      ).not.toHaveProperty("delivery");
    });

    it("names the harness and its project, never a value", () => {
      const data = build("requested");
      expect(data.recipientLabel).toBe("claude in project-a");
      expect(JSON.stringify(data)).not.toMatch(/secret|capability|session-key/iu);
    });

    it("carries the can-bill line like any other use of a provider key", () => {
      expect(build("requested", undefined, true).canBill).toBe(true);
      expect(build("requested", undefined, false)).not.toHaveProperty("canBill");
    });

    it("tells the asker the next step and that it never holds the key", () => {
      const approved = vaultApprovalEntryTextForTests(build("resolved", "approve"));
      expect(approved).toContain("A Vault file was approved for claude in project-a");
      expect(approved).toContain("you never receive the key");
      expect(approved).toContain("keys of the teammate start");
      const pending = vaultApprovalEntryTextForTests(build("requested"));
      expect(pending).toContain("Vault file requested for claude in project-a");
      expect(pending).toContain(VAULT_REQUEST_PENDING_TEXT);
      const denied = vaultApprovalEntryTextForTests(build("resolved", "deny"));
      expect(denied).toContain("did NOT approve a Vault file");
    });
  });

  describe("a flow's webhook", () => {
    const webhookRequest = {
      ...request,
      target: {
        principalType: "integration" as const,
        principalId: "flow-webhook:ws-1:gh%3Apr-events:github-pr",
        projectId: "project-a",
      },
      actions: ["use" as const],
    };
    const build = (event: "requested" | "resolved", decision?: "approve" | "deny") =>
      buildVaultApprovalEntryData({
        event,
        request: webhookRequest,
        itemName: "OpenAI API key",
        itemKind: "api-key",
        itemIsProviderKey: true,
        ...(decision ? { decision } : {}),
      });

    it("names the webhook, decoded, as the recipient on the request and its decision", () => {
      expect(build("requested").flowWebhook).toEqual({ flow: "gh:pr-events", trigger: "github-pr" });
      expect(build("resolved", "approve").flowWebhook).toEqual({ flow: "gh:pr-events", trigger: "github-pr" });
      expect(
        buildVaultApprovalEntryData({ event: "requested", request, itemName: "k", itemKind: "api-key" }),
      ).not.toHaveProperty("flowWebhook");
    });

    it("never says it can bill: the webhook only checks signatures with the key", () => {
      expect(build("requested")).not.toHaveProperty("canBill");
    });

    it("tells the asker the grant is the webhook's and not its own", () => {
      const approved = vaultApprovalEntryTextForTests(build("resolved", "approve"));
      expect(approved).toContain('The operator approved the webhook "github-pr" of the flow "gh:pr-events"');
      expect(approved).toContain("you cannot use the item yourself");
      expect(approved).not.toContain("Use the item");
      // The grant does not arm a trigger that was built disabled (2026-11-21, instance.example.com).
      expect(approved).toContain("The approval does not switch the trigger on");
      expect(approved).not.toContain("the webhook is ready");
      const pending = vaultApprovalEntryTextForTests(build("requested"));
      expect(pending).toContain('Vault access requested for the webhook "github-pr" of the flow "gh:pr-events"');
      expect(pending).toContain(VAULT_REQUEST_PENDING_TEXT);
      const denied = vaultApprovalEntryTextForTests(build("resolved", "deny"));
      expect(denied).toContain('did NOT approve the webhook "github-pr"');
    });
  });

  it("carries the decision only on the resolved event", () => {
    expect(
      buildVaultApprovalEntryData({ event: "requested", request, itemName: "k", itemKind: "api-key" }).decision,
    ).toBeUndefined();
    expect(
      buildVaultApprovalEntryData({
        event: "resolved",
        request,
        itemName: "k",
        itemKind: "api-key",
        decision: "deny",
      }).decision,
    ).toBe("deny");
  });
});

describe("vault binding mismatch wording (#608)", () => {
  const binding = {
    principalType: "agent" as const,
    principalId: "main",
    projectId: "00000000-0000-0000-0000-000000000000",
    consumer: "google-workspace",
    purpose: "read-only Gmail listing",
  };
  const caller = {
    principalType: "agent" as const,
    principalId: "flow:ws-1:daily-report",
    agentId: "flow:ws-1:daily-report",
    projectId: "f3b4c5b3-fd55-4e0c-804c-e7a1d3c3540f",
    consumer: "google-workspace",
    purpose: "the daily report run",
  } as unknown as VaultAuthorizationContext;

  it("does not prefix a principal id that already carries its own namespace", () => {
    // The first live reader saw `agent:flow:<ws>:<name>` while the same line's
    // header named it `flow:<ws>:<name>` -- two spellings of one principal.
    const detail = describeBindingMismatch(binding as never, caller);
    expect(detail).toContain("flow:ws-1:daily-report");
    expect(detail).not.toContain("agent:flow:");
    // A bare id still gets its type, because there it adds information.
    expect(detail).toContain("agent:main");
  });

  it("reports a purpose mismatch only when nothing more concrete disagreed", () => {
    // Principal already differs here, so purpose is a consequence, not a cause.
    expect(describeBindingMismatch(binding as never, caller)).not.toContain("purpose");

    const samePrincipal = { ...caller, principalId: "main", agentId: "main", projectId: binding.projectId };
    const detail = describeBindingMismatch(binding as never, samePrincipal as never);
    expect(detail).toContain("purpose");
    // The caller's own text is safe to echo; the binding's belongs to another principal.
    expect(detail).toContain("the daily report run");
    expect(detail).not.toContain("read-only Gmail listing");
  });
});

describe("vault approval emitter registry", () => {
  const data = buildVaultApprovalEntryData({
    event: "requested",
    request: {
      id: "req-registry",
      itemId: "item-1",
      requester: { principalType: "agent", principalId: "w", projectId: "p" },
      target: { principalType: "agent", principalId: "w", projectId: "p" },
      effect: "allow",
      actions: ["discover", "use"],
      status: "pending",
      createdAt: 1,
      expiresAt: 2,
    },
    itemName: "Billing API key",
    itemKind: "api-key",
  });

  it("stays silent when the gateway has not installed emitters", async () => {
    // A provider fork evaluates this module with no chat to write to. Silence
    // is the correct behaviour there, not a missing-dependency throw.
    await expect(emitVaultApprovalRequested({ sessionKey: "agent:w:chat", data })).resolves.toBeUndefined();
  });

  it("uses the emitters the gateway installed, and stops on unregister", async () => {
    const recorded = recordingEmitters();
    const unregister = registerVaultApprovalEmitters(recorded.emitters);
    await emitVaultApprovalRequested({ sessionKey: "agent:w:chat", data });
    expect(recorded.calls).toHaveLength(1);

    unregister();
    await emitVaultApprovalRequested({ sessionKey: "agent:w:chat", data });
    expect(recorded.calls).toHaveLength(1);
  });
});

describe("vault approval callback", () => {
  let root: string;
  let store: VaultStore;
  let service: VaultService;
  let recorded: ReturnType<typeof recordingEmitters>;

  const build = (emitters: VaultApprovalEntryEmitters) => {
    service = new VaultService({ store, approvalEntryEmitters: emitters });
    return service.initialize();
  };

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-approval-"));
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 11) },
        protection: "memory",
      }),
    });
    recorded = recordingEmitters();
    await build(recorded.emitters);
  });

  afterEach(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function sharedItem() {
    const owner = ownerContext();
    const item = await service.createItem(owner, {
      metadata: metadata("Billing API key"),
      material: Buffer.from("secret"),
    });
    await service.grantItem(owner, {
      itemId: item.id,
      principalType: "agent",
      principalId: "worker-a",
      actions: ["discover"],
    });
    return item;
  }

  it("puts a pending card in the requesting chat without exposing the session key", async () => {
    const item = await sharedItem();
    const result = await service.requestAccess(agentContext(), {
      itemId: item.id,
      actions: ["discover", "use"],
      reason: "call the billing API",
    });
    await flush();

    expect(result.status).toBe("pending");
    // The request object reaches agent tools and the Vault UI. Routing stays out.
    expect(JSON.stringify(result)).not.toContain("chat-1");

    const append = recorded.calls.find((entry) => entry.call === "append");
    expect(append).toBeDefined();
    expect(append!.params.sessionKey).toBe("agent:worker-a:chat-1");
    expect(append!.params.type).toBe(VAULT_APPROVAL_ENTRY_TYPE);
    expect(append!.params.modelContextLimit).toBe(1);
    expect(append!.params.rollupKey).toBe(
      `${VAULT_APPROVAL_ENTRY_TYPE}:${(result as { request: { id: string } }).request.id}`,
    );
    expect(append!.params.idempotencyKey).toContain(":requested");
  });

  const providerKeyMetadata = (title: string): VaultItemMetadata =>
    metadata(title, {
      provenance: {
        sourceType: "provider-connect",
        provider: "openai",
        consumers: ["provider:openai"],
      },
    });

  async function sharedProviderKey() {
    const owner = ownerContext();
    const item = await service.createItem(owner, {
      metadata: providerKeyMetadata("openai API key"),
      material: Buffer.from("secret"),
    });
    await service.grantItem(owner, {
      itemId: item.id,
      principalType: "agent",
      principalId: "worker-a",
      actions: ["discover"],
    });
    return item;
  }

  it("says a request to use a provider key can bill, on the chat card and on the Vault list", async () => {
    const item = await sharedProviderKey();
    const pending = await service.requestAccess(agentContext(), {
      itemId: item.id,
      actions: ["discover", "use"],
    });
    await flush();
    const requestId = (pending as { request: { id: string } }).request.id;

    const append = recorded.calls.find((entry) => entry.call === "append");
    expect((append!.params.data as { canBill?: boolean }).canBill).toBe(true);
    // The model reads the entry text, not the card, so the note is not in it.
    expect(append!.params.text).not.toMatch(/bill/i);

    const listed = await service.listAccessRequests(operatorContext(), { status: "pending" });
    expect(listed).toEqual([expect.objectContaining({ id: requestId, canBill: true })]);

    // Decided, the card and the list carry no such note.
    recorded.calls.length = 0;
    await service.decideAccessRequest(operatorContext(), requestId, { decision: "approve" });
    await flush();
    const deliver = recorded.calls.find((entry) => entry.call === "deliver");
    expect((deliver!.params.input as { data: Record<string, unknown> }).data).not.toHaveProperty("canBill");
    const decided = await service.listAccessRequests(operatorContext(), { status: "approved" });
    expect(decided).toEqual([expect.objectContaining({ id: requestId })]);
    expect(decided[0]).not.toHaveProperty("canBill");
  });

  it("says nothing about billing on a request for an item that is not a provider key", async () => {
    const item = await sharedItem();
    await service.requestAccess(agentContext(), { itemId: item.id, actions: ["discover", "use"] });
    await flush();

    const append = recorded.calls.find((entry) => entry.call === "append");
    expect(append!.params.data).not.toHaveProperty("canBill");
    const listed = await service.listAccessRequests(operatorContext(), { status: "pending" });
    expect(listed[0]).not.toHaveProperty("canBill");
  });

  it("resumes the requesting chat when the operator approves", async () => {
    const item = await sharedItem();
    const pending = await service.requestAccess(agentContext(), {
      itemId: item.id,
      actions: ["discover", "use"],
    });
    const requestId = (pending as { request: { id: string } }).request.id;
    recorded.calls.length = 0;

    await service.decideAccessRequest(operatorContext(), requestId, { decision: "approve" });
    await flush();

    const deliver = recorded.calls.find((entry) => entry.call === "deliver");
    expect(deliver).toBeDefined();
    expect(deliver!.params.sessionKey).toBe("agent:worker-a:chat-1");
    // `defer`, never `interrupt`: a decision for a chat still in its turn runs
    // right after it, behind the request's own entry (approval-entries.resume.test.ts).
    expect(deliver!.params.steerMode).toBe("defer");
    expect(deliver!.params.idempotencyKey).toBe(
      `${VAULT_APPROVAL_ENTRY_TYPE}:${requestId}:resolved:agent:worker-a:chat-1`,
    );
    const input = deliver!.params.input as { data: { decision: string }; severity: string };
    expect(input.data.decision).toBe("approve");
    expect(input.severity).toBe("info");
  });

  it("tells the requesting chat about a denial", async () => {
    const item = await sharedItem();
    const pending = await service.requestAccess(agentContext(), {
      itemId: item.id,
      actions: ["discover", "use"],
    });
    const requestId = (pending as { request: { id: string } }).request.id;
    recorded.calls.length = 0;

    await service.decideAccessRequest(operatorContext(), requestId, { decision: "deny" });
    await flush();

    const deliver = recorded.calls.find((entry) => entry.call === "deliver");
    const input = deliver!.params.input as { data: { decision: string }; severity: string };
    expect(input.data.decision).toBe("deny");
    expect(input.severity).toBe("warn");
  });

  it("points a deduplicated repeat at the chat that asked most recently", async () => {
    const item = await sharedItem();
    const first = await service.requestAccess(agentContext(), {
      itemId: item.id,
      actions: ["discover", "use"],
    });
    const requestId = (first as { request: { id: string } }).request.id;

    // Same agent, same project, same actions: deduplicates onto the same row.
    const second = await service.requestAccess(agentContext({ sessionKey: "agent:worker-a:chat-2" }), {
      itemId: item.id,
      actions: ["discover", "use"],
    });
    expect((second as { request: { id: string } }).request.id).toBe(requestId);
    expect(store.getAccessRequestSessionKey(requestId)).toBe("agent:worker-a:chat-2");

    recorded.calls.length = 0;
    await service.decideAccessRequest(operatorContext(), requestId, { decision: "approve" });
    await flush();
    expect(recorded.calls.find((entry) => entry.call === "deliver")!.params.sessionKey).toBe("agent:worker-a:chat-2");
  });

  it("records no chat for a request with no session, and emits nothing", async () => {
    const item = await sharedItem();
    recorded.calls.length = 0;
    const pending = await service.requestAccess(agentContext({ sessionKey: undefined }), {
      itemId: item.id,
      actions: ["discover", "use"],
    });
    await flush();
    const requestId = (pending as { request: { id: string } }).request.id;
    expect(store.getAccessRequestSessionKey(requestId)).toBeUndefined();
    expect(recorded.calls).toEqual([]);

    await service.decideAccessRequest(operatorContext(), requestId, { decision: "approve" });
    await flush();
    expect(recorded.calls).toEqual([]);
  });

  // #603. Before the fix, approving was two writes: create the grant, then
  // finalise the request. A failure between them left an allow grant live
  // against a row the UI still showed as pending, and denying afterwards did
  // not revoke it. On the old order this test fails on the first expect --
  // the grant survives.
  it("leaves no grant behind when the decision cannot be written", async () => {
    const item = await sharedItem();
    const pending = await service.requestAccess(agentContext(), {
      itemId: item.id,
      actions: ["discover", "use"],
    });
    const requestId = (pending as { request: { id: string } }).request.id;
    const grantsBefore = store.listGrants(item.id).length;

    // Inject the failure exactly between the request update and the grant
    // write, inside the transaction.
    expect(() =>
      store.approveAccessRequest({
        id: requestId,
        decidedBy: { principalType: "operator", principalId: "operator-ui" },
        grant: {
          itemId: item.id,
          principalType: "agent",
          principalId: "worker-a",
          projectId: "project-a",
          actions: ["discover", "use"],
        },
        onBeforeGrantForTests: () => {
          throw new Error("store died mid-decision");
        },
      }),
    ).toThrow("store died mid-decision");

    // Neither half may survive.
    expect(store.listGrants(item.id)).toHaveLength(grantsBefore);
    expect(store.getAccessRequest(requestId)?.status).toBe("pending");
  });

  it("writes the grant and the decision together on a real approval", async () => {
    const item = await sharedItem();
    const pending = await service.requestAccess(agentContext(), {
      itemId: item.id,
      actions: ["discover", "use"],
    });
    const requestId = (pending as { request: { id: string } }).request.id;

    const decided = await service.decideAccessRequest(operatorContext(), requestId, {
      decision: "approve",
    });

    expect(decided.status).toBe("approved");
    expect(decided.grantId).toBeTruthy();
    // The recorded grant id must be a grant that actually exists.
    expect(store.getGrant(decided.grantId!)).toBeDefined();
    expect(store.getGrant(decided.grantId!)?.itemId).toBe(item.id);
  });

  it("does not re-grant when the recipient already holds the access", async () => {
    // grantItem's reuse short-circuit means the writer never runs; the
    // decision then has to be written on its own or the request stays pending.
    const owner = ownerContext();
    const item = await service.createItem(owner, {
      metadata: metadata("Already shared key"),
      material: Buffer.from("secret"),
    });
    await service.grantItem(owner, {
      itemId: item.id,
      principalType: "agent",
      principalId: "worker-b",
      actions: ["discover", "use"],
    });
    const before = store.listGrants(item.id).length;

    const pending = await service.requestAccess(agentContext({ principalId: "worker-b", agentId: "worker-b" }), {
      itemId: item.id,
      target: { principalType: "agent", principalId: "worker-b" },
      actions: ["discover", "use"],
    });
    if (pending.status !== "pending") {
      // Already granted is a valid short-circuit in requestAccess itself.
      expect(pending.status).toBe("already-granted");
      return;
    }
    const decided = await service.decideAccessRequest(operatorContext(), pending.request.id, {
      decision: "approve",
    });
    expect(decided.status).toBe("approved");
    expect(store.listGrants(item.id)).toHaveLength(before);
  });

  // #608. The reason has to reach the caller, not just the audit log.
  it("carries the recorded denial reason on the error", async () => {
    const item = await sharedItem();
    // worker-b holds no grant at all, so use is refused on policy.
    await expect(
      service.getItem(agentContext({ principalId: "worker-b", agentId: "worker-b" }), {
        itemId: item.id,
        mode: "use",
      }),
    ).rejects.toMatchObject({
      name: "VaultAccessDeniedError",
      reason: "policy_denied",
    });
  });

  it("never lets a failed entry fail the vault operation", async () => {
    store.close();
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-approval-fail-"));
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 11) },
        protection: "memory",
      }),
    });
    const exploding: VaultApprovalEntryEmitters = {
      appendPassive: async () => {
        throw new Error("transcript unavailable");
      },
      deliverTurn: async () => {
        throw new Error("session queue unavailable");
      },
    };
    await build(exploding);

    const item = await sharedItem();
    const pending = await service.requestAccess(agentContext(), {
      itemId: item.id,
      actions: ["discover", "use"],
    });
    await flush();
    expect(pending.status).toBe("pending");

    const requestId = (pending as { request: { id: string } }).request.id;
    const decided = await service.decideAccessRequest(operatorContext(), requestId, {
      decision: "approve",
    });
    await flush();
    // The grant and the decision are durable whatever the transcript did.
    expect(decided.status).toBe("approved");
    expect(decided.grantId).toBeTruthy();
  });
});
