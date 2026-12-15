import { createHmac } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lookupFlowWebhookFacts } from "../../flowdown/ingress/flow-webhook-facts.js";
import type { FlowTriggerSubscription } from "../../flowdown/store/trigger-registry.js";
import { verifyHmacIfConfigured } from "../../gateway/player-one-registrations/webhooks/webhookIngress.js";
import { flowWebhookPrincipalId } from "../../vault/flow-webhook-principal.js";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { VaultService } from "../../vault/service.js";
import { VaultStore } from "../../vault/store.js";
import type { VaultAuthorizationContext } from "../../vault/types.js";

const holder = vi.hoisted(() => ({ service: undefined as unknown, subscriptions: [] as unknown[] }));
vi.mock("../../vault/runtime.js", () => ({
  getVaultService: async () => holder.service,
}));
// The flows the Vault checks a request against, read by the real lookup.
vi.mock("../../flowdown/list.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../flowdown/list.js")>()),
  getAllFlowTriggerSubscriptions: async () => holder.subscriptions,
}));
// The workspace's one project, as the ingress and the request both look it up.
vi.mock("../../projects/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../projects/store.js")>()),
  listProjectsForEntity: () => [{ id: "project-a" }],
  getProject: () => undefined,
}));

// The chat's project workspace and the asker's jail, as the real seam reads them.
const chat = vi.hoisted(() => ({ projectWorkspaceId: null as string | null, jailed: {} as Record<string, boolean> }));
vi.mock("../session-project-workspace.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../session-project-workspace.js")>()),
  // Its folder is one the asker's own lookup does not know: the match is by id alone.
  resolveSessionProjectWorkspace: () =>
    chat.projectWorkspaceId
      ? { workspaceDir: "/tmp/project-folder", workspaceId: chat.projectWorkspaceId, workspaceName: "Testing" }
      : null,
}));
vi.mock("../policy/local-resource-principal.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../policy/local-resource-principal.js")>();
  return {
    ...original,
    isAgentJailed: (agentId: string | null | undefined) =>
      agentId && agentId in chat.jailed ? chat.jailed[agentId] : original.isAgentJailed(agentId),
  };
});

import type { FlowWebhookWorkspaceLookup } from "./oc-vault-tool.flow-webhook.js";
import { createOcVaultTool } from "./oc-vault-tool.js";

/**
 * A signed flow webhook's secret reaches its webhook through the operator: an
 * agent asks with `oc_vault access_request` (principalType integration), the
 * operator approves, and the grant names exactly the principal the ingress
 * verifies as (`webhookIngress.ts`). The Slack lesson: a grant to any other
 * spelling of the consumer is a grant to nobody.
 */

const projectId = "project-a";
const workspaceId = "8f0c2d4e-1111-4a2b-9c3d-000000000001";
const otherWorkspaceId = "8f0c2d4e-2222-4a2b-9c3d-000000000002";
const principalId = `flow-webhook:${workspaceId}:gh-pr-events:github-pr`;
const config = { agents: { list: [{ id: "main", default: true }, { id: "worker-a" }] } };
const notifications: Array<{ question: string }> = [];

const agentOwnWorkspaceId = "8f0c2d4e-3333-4a2b-9c3d-000000000003";
const workspacesByDir: Record<string, string> = {
  "/tmp/workspace": workspaceId,
  "/tmp/other-workspace": otherWorkspaceId,
  "/tmp/agent-own": agentOwnWorkspaceId,
};
const lookup: FlowWebhookWorkspaceLookup = async (workspaceDir) =>
  workspacesByDir[workspaceDir] ? { workspaceId: workspacesByDir[workspaceDir], projectId } : null;

function toolFor(agentId: string, workspaceDir = "/tmp/workspace") {
  const tool = createOcVaultTool(
    { agentId, sessionKey: `agent:${agentId}:main`, workspaceDir, projectId, config },
    {
      resolveProjectId: (value) => (value === projectId ? projectId : undefined),
      lookupFlowWebhookWorkspace: lookup,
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

const operator: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "operator-ui",
  projectId,
  consumer: "vault-ui",
  purpose: "operator",
  operator: true,
};

const subscription = (wsId = workspaceId, flowName = "gh-pr-events", trigger = "github-pr"): FlowTriggerSubscription =>
  ({
    id: `trigger-${flowName}-${trigger}`,
    subscriptionId: "sub-1",
    flowName,
    flowPath: `/tmp/workspace/flows/${flowName}/FLOW.md`,
    workspaceId: wsId,
    type: "event",
    state: "active",
    declaration: {
      eventType: "webhook.fired",
      name: trigger,
      filter: { name: trigger },
      signingSecretRef: { source: "vault", provider: "player-one", id: itemIdFor() },
      signingHeader: "x-hub-signature-256",
    },
  }) as unknown as FlowTriggerSubscription;

let itemId = "";
const itemIdFor = () => itemId;
const signingMaterial = Buffer.from("test-material-for-hmac");

async function deliver(sub = subscription()) {
  const body = Buffer.from('{"action":"opened"}');
  const signature = `sha256=${createHmac("sha256", signingMaterial).update(body).digest("hex")}`;
  return await verifyHmacIfConfigured(sub, body, { "x-hub-signature-256": signature });
}

describe("oc_vault access_request for a flow's webhook", () => {
  let root: string;
  let store: VaultStore;
  let service: VaultService;
  let otherItemId = "";

  beforeEach(async () => {
    notifications.length = 0;
    chat.projectWorkspaceId = null;
    chat.jailed = {};
    root = fs.mkdtempSync(path.join(os.tmpdir(), "oc-vault-flow-webhook-"));
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 7) },
        protection: "memory",
      }),
    });
    service = new VaultService({ store, flowWebhooks: lookupFlowWebhookFacts });
    await service.initialize();
    holder.service = service;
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
    itemId = (
      await service.createItem(main, {
        metadata: { kind: "api-key", title: "GitHub PR webhook secret", tags: [], aliases: [] },
        material: signingMaterial,
      })
    ).id;
    otherItemId = (
      await service.createItem(main, {
        metadata: { kind: "api-key", title: "A provider key", tags: [], aliases: [] },
        material: Buffer.from("provider-key-material"),
      })
    ).id;
    holder.subscriptions = [subscription()];
  });

  afterEach(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const ref = () => ({ source: "vault", provider: "player-one", id: itemId });
  const ask = (extra: Record<string, unknown> = {}) => ({
    action: "access_request",
    ref: ref(),
    access: "use",
    principalType: "integration",
    principalId,
    reason: "verify GitHub's signed PR events",
    ...extra,
  });

  it("asks for use by exactly the principal the ingress verifies as, and the operator's approval lets the webhook fire", async () => {
    const answer = await call(toolFor("main"), ask());
    expect(answer).toMatchObject({
      ok: true,
      status: "pending_operator_approval",
      request: {
        target: { principalType: "integration", principalId, projectId },
        actions: ["use"],
        effect: "allow",
      },
    });
    expect(notifications[0]?.question).toContain("the webhook “github-pr” of the flow “gh-pr-events”");

    // The request alone grants nothing: the delivery still cannot be verified.
    expect(store.listGrants(itemId).some((grant) => grant.principalType === "integration")).toBe(false);
    await expect(deliver()).resolves.toEqual({ ok: false, reason: "hmac_verification_unavailable_sha256" });

    const requestId = (answer.request as { id: string }).id;
    await service.decideAccessRequest(operator, requestId, { decision: "approve" });

    expect(store.listGrants(itemId).filter((grant) => grant.principalType === "integration")).toEqual([
      expect.objectContaining({ principalId, projectId, effect: "allow", actions: ["use"] }),
    ]);
    await expect(deliver()).resolves.toEqual({ ok: true });
    // The grant is that webhook's alone: the same flow in another workspace is not it.
    await expect(deliver(subscription(otherWorkspaceId))).resolves.toMatchObject({ ok: false });
  });

  it("lets an agent ask for its own workspace's webhook without owning the item, and a denial grants nothing", async () => {
    const answer = await call(toolFor("worker-a"), ask());
    expect(answer).toMatchObject({ ok: true, status: "pending_operator_approval" });
    await service.decideAccessRequest(operator, (answer.request as { id: string }).id, { decision: "deny" });
    expect(store.listGrants(itemId).some((grant) => grant.principalType === "integration")).toBe(false);
    await expect(deliver()).resolves.toMatchObject({ ok: false });
  });

  it("refuses the webhook of a flow in another workspace", async () => {
    const answer = await call(
      toolFor("main"),
      ask({ principalId: `flow-webhook:${otherWorkspaceId}:gh-pr-events:github-pr` }),
    );
    expect(answer).toMatchObject({ ok: false, reason: "flow_webhook_outside_workspace" });
    expect(store.listAccessRequests({ itemId })).toEqual([]);
  });

  it("in a project chat, asks for the webhook of a flow in the project's workspace, where the agent's flows land", async () => {
    // instance.example.com, 20 Nov: main built gh-pr-events in the Testing project's workspace,
    // and its ask was refused because main's own workspace is another one.
    chat.projectWorkspaceId = workspaceId;
    chat.jailed = { main: false };
    const answer = await call(toolFor("main", "/tmp/agent-own"), ask());
    expect(answer).toMatchObject({
      ok: true,
      status: "pending_operator_approval",
      request: { target: { principalType: "integration", principalId, projectId }, actions: ["use"] },
    });
    await service.decideAccessRequest(operator, (answer.request as { id: string }).id, { decision: "approve" });
    await expect(deliver()).resolves.toEqual({ ok: true });
  });

  it("lets an agent other than main ask from a project chat too", async () => {
    // main skips the Vault's own-project check; an ordinary agent does not.
    chat.projectWorkspaceId = workspaceId;
    chat.jailed = { "worker-a": false };
    const answer = await call(toolFor("worker-a", "/tmp/agent-own"), ask());
    expect(answer).toMatchObject({
      ok: true,
      status: "pending_operator_approval",
      request: { target: { principalType: "integration", principalId, projectId }, actions: ["use"] },
    });
  });

  it("refuses a jailed agent the project's workspace, since it cannot write a flow there", async () => {
    chat.projectWorkspaceId = workspaceId;
    chat.jailed = { main: true };
    const answer = await call(toolFor("main", "/tmp/agent-own"), ask());
    expect(answer).toMatchObject({ ok: false, reason: "flow_webhook_outside_workspace" });
    expect(store.listAccessRequests({ itemId })).toEqual([]);
  });

  it("reaches only the chat's own project workspace, never another workspace", async () => {
    chat.projectWorkspaceId = workspaceId;
    chat.jailed = { main: false };
    holder.subscriptions = [subscription(otherWorkspaceId)];
    const answer = await call(
      toolFor("main", "/tmp/agent-own"),
      ask({ principalId: `flow-webhook:${otherWorkspaceId}:gh-pr-events:github-pr` }),
    );
    expect(answer).toMatchObject({ ok: false, reason: "flow_webhook_outside_workspace" });
    expect(store.listAccessRequests({ itemId })).toEqual([]);
    expect(notifications).toEqual([]);
  });

  it("refuses any item but the one the trigger signs with", async () => {
    // A throwaway signed trigger must not be a way to a grant on a key the agent knows.
    const answer = await call(
      toolFor("main"),
      ask({ ref: { source: "vault", provider: "player-one", id: otherItemId } }),
    );
    expect(answer).toMatchObject({ ok: false, error: "access_denied", reason: "flow_webhook_item_mismatch" });
    expect(store.listAccessRequests({ itemId: otherItemId })).toEqual([]);
    expect(notifications).toEqual([]);
  });

  it("grants one webhook, never another whose names join to the same text", async () => {
    // Flow `a` with trigger `b:c`, and flow `a:b` with trigger `c`.
    holder.subscriptions = [subscription(workspaceId, "a", "b:c"), subscription(workspaceId, "a:b", "c")];
    const answer = await call(
      toolFor("main"),
      ask({ principalId: flowWebhookPrincipalId({ workspaceId, flowName: "a", trigger: "b:c" }) }),
    );
    expect(answer).toMatchObject({ ok: true, status: "pending_operator_approval" });
    await service.decideAccessRequest(operator, (answer.request as { id: string }).id, { decision: "approve" });

    await expect(deliver(subscription(workspaceId, "a", "b:c"))).resolves.toEqual({ ok: true });
    await expect(deliver(subscription(workspaceId, "a:b", "c"))).resolves.toMatchObject({ ok: false });
  });

  it("refuses a trigger the flow does not declare, and any other integration", async () => {
    await expect(
      call(toolFor("main"), ask({ principalId: `flow-webhook:${workspaceId}:gh-pr-events:other` })),
    ).resolves.toMatchObject({ ok: false, reason: "flow_webhook_not_found" });
    await expect(call(toolFor("main"), ask({ principalId: "channel:slack" }))).resolves.toMatchObject({
      ok: false,
      reason: "recipient_flow_webhook_invalid",
    });
    expect(store.listAccessRequests({ itemId })).toEqual([]);
  });

  it("never grants a webhook from the agent's side: share and any access but use are refused", async () => {
    await expect(call(toolFor("main"), ask({ action: "share" }))).resolves.toMatchObject({
      ok: false,
      reason: "flow_webhook_request_only",
    });
    for (const access of ["read", "owner", "block", "file"]) {
      await expect(call(toolFor("main"), ask({ access }))).resolves.toMatchObject({
        ok: false,
        reason: "flow_webhook_request_only",
      });
    }
    expect(store.listGrants(itemId).some((grant) => grant.principalType === "integration")).toBe(false);
    expect(store.listAccessRequests({ itemId })).toEqual([]);
  });
});
