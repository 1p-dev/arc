import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FlowWebhookFacts, FlowWebhookLookup } from "./flow-webhook-grant.js";
import type { FlowWebhookPrincipal } from "./flow-webhook-principal.js";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { VaultService } from "./service.js";
import { VaultStore } from "./store.js";
import type { VaultAction, VaultAuthorizationContext } from "./types.js";

/**
 * The Vault service, not the tool in front of it, decides whether a flow
 * webhook may be granted an item: the trigger must exist, sign with exactly
 * that item and ask in the target's project, and get `use` alone. It decides
 * again when the operator approves, because the flow may have changed since.
 */

const projectId = "project-a";
const principalId = "flow-webhook:ws-1:gh-pr-events:github-pr";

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

const operator: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "operator-ui",
  projectId,
  consumer: "vault-ui",
  purpose: "operator",
  operator: true,
};

describe("vault service: a flow webhook's grant", () => {
  let root: string;
  let store: VaultStore;
  let facts: FlowWebhookFacts | null;
  let asked: FlowWebhookPrincipal[];
  let lookup: FlowWebhookLookup;
  let service: VaultService;
  let signingItem: string;
  let providerKey: string;

  const newService = (withLookup = true) =>
    new VaultService({ store, ...(withLookup ? { flowWebhooks: lookup } : {}) });

  const ask = (
    itemId: string,
    overrides: { effect?: "allow" | "deny"; actions?: VaultAction[]; projectId?: string } = {},
    on: VaultService = service,
  ) =>
    on.requestAccess(main, {
      itemId,
      target: { principalType: "integration", principalId, projectId: overrides.projectId ?? projectId },
      effect: overrides.effect ?? "allow",
      actions: overrides.actions ?? ["use"],
      reason: "verify signed PR events",
    });

  const create = async (title: string) =>
    (
      await service.createItem(main, {
        metadata: { kind: "api-key", title, tags: [], aliases: [] },
        material: Buffer.from(`material-of-${title}`),
      })
    ).id;

  const webhookGrants = (itemId: string) =>
    store.listGrants(itemId).filter((grant) => grant.principalType === "integration");

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-flow-webhook-"));
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 9) },
        protection: "memory",
      }),
    });
    asked = [];
    lookup = async (principal) => {
      asked.push(principal);
      return facts;
    };
    service = newService();
    await service.initialize();
    signingItem = await create("GitHub PR webhook secret");
    providerKey = await create("Provider key");
    facts = { projectId, signingItemIds: [signingItem] };
  });

  afterEach(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("asks the flows about exactly the webhook the principal names", async () => {
    await expect(ask(signingItem)).resolves.toMatchObject({ status: "pending" });
    expect(asked).toEqual([{ workspaceId: "ws-1", flowName: "gh-pr-events", trigger: "github-pr" }]);
  });

  it("refuses an item the trigger does not sign with, such as a provider key it knows", async () => {
    await expect(ask(providerKey)).rejects.toMatchObject({
      name: "VaultAccessDeniedError",
      reason: "flow_webhook_item_mismatch",
    });
    expect(store.listAccessRequests({ itemId: providerKey })).toEqual([]);
  });

  it.each([
    ["flow_webhook_not_found", null],
    ["flow_webhook_not_signed", { projectId, signingItemIds: [] }],
    ["flow_webhook_project_ambiguous", { projectId: undefined, signingItemIds: ["<signing>"] }],
    ["flow_webhook_project_mismatch", { projectId: "project-b", signingItemIds: ["<signing>"] }],
  ] as const)("refuses with %s", async (reason, given) => {
    facts = given && {
      ...given,
      signingItemIds: given.signingItemIds.map((id) => (id === "<signing>" ? signingItem : id)),
    };
    await expect(ask(signingItem)).rejects.toMatchObject({ reason });
    expect(store.listAccessRequests({ itemId: signingItem })).toEqual([]);
  });

  it("refuses anything but an allow for use", async () => {
    for (const overrides of [{ actions: ["discover", "use"] as VaultAction[] }, { effect: "deny" as const }]) {
      await expect(ask(signingItem, overrides)).rejects.toMatchObject({ reason: "flow_webhook_use_only" });
    }
    expect(store.listAccessRequests({ itemId: signingItem })).toEqual([]);
  });

  it("refuses every webhook when no gateway registered the flows to check against", async () => {
    const unchecked = newService(false);
    await unchecked.initialize();
    await expect(ask(signingItem, {}, unchecked)).rejects.toMatchObject({
      reason: "flow_webhook_lookup_unavailable",
    });
    expect(store.listAccessRequests({ itemId: signingItem })).toEqual([]);
  });

  it("checks again on approval, so a flow changed since the request is not granted", async () => {
    const requested = await ask(signingItem);
    const requestId = requested.status === "pending" ? requested.request.id : "";

    // The flow now signs with another item, then is deleted: neither approval grants.
    facts = { projectId, signingItemIds: [providerKey] };
    await expect(service.decideAccessRequest(operator, requestId, { decision: "approve" })).rejects.toMatchObject({
      reason: "flow_webhook_item_mismatch",
    });
    facts = null;
    await expect(service.decideAccessRequest(operator, requestId, { decision: "approve" })).rejects.toMatchObject({
      reason: "flow_webhook_not_found",
    });
    expect(webhookGrants(signingItem)).toEqual([]);
    expect(store.getAccessRequest(requestId)?.status).toBe("pending");

    // A denial needs no check: the operator can always say no.
    await expect(service.decideAccessRequest(operator, requestId, { decision: "deny" })).resolves.toMatchObject({
      status: "denied",
    });
  });

  describe("when the signing item was merged into another", () => {
    // A merge of duplicate items retires one id as a redirect to the survivor,
    // which is what the ingress and every request follow. A flow written before
    // the merge still names the retired id, and its deliveries still verify.
    let retired: string;

    beforeEach(async () => {
      retired = await create("Duplicate GitHub PR webhook secret");
      expect(store.mergeItemInto(retired, signingItem)).toBe(true);
      facts = { projectId, signingItemIds: [retired] };
    });

    it("grants the survivor to a flow that still names the retired id", async () => {
      const requested = await ask(signingItem);
      expect(requested.status).toBe("pending");
      const requestId = requested.status === "pending" ? requested.request.id : "";
      await expect(service.decideAccessRequest(operator, requestId, { decision: "approve" })).resolves.toMatchObject({
        status: "approved",
      });
      expect(webhookGrants(signingItem)).toEqual([
        expect.objectContaining({ principalId, projectId, effect: "allow", actions: ["use"] }),
      ]);
    });

    it("grants it too when the agent asks by the retired id", async () => {
      await expect(ask(retired)).resolves.toMatchObject({ status: "pending" });
    });

    it("still refuses an item the merge did not touch", async () => {
      await expect(ask(providerKey)).rejects.toMatchObject({ reason: "flow_webhook_item_mismatch" });
      expect(store.listAccessRequests({ itemId: providerKey })).toEqual([]);
    });
  });

  it("grants use alone, in the webhook's project, when the flow still agrees", async () => {
    const requested = await ask(signingItem);
    const requestId = requested.status === "pending" ? requested.request.id : "";
    await expect(service.decideAccessRequest(operator, requestId, { decision: "approve" })).resolves.toMatchObject({
      status: "approved",
    });
    expect(webhookGrants(signingItem)).toEqual([
      expect.objectContaining({ principalId, projectId, effect: "allow", actions: ["use"] }),
    ]);
  });
});
