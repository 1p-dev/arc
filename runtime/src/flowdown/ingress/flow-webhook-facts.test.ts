import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FlowTriggerSubscription } from "../store/trigger-registry.js";

const flows = vi.hoisted(() => ({
  subscriptions: [] as FlowTriggerSubscription[],
  projectsOf: new Map<string, Array<{ id: string }>>(),
}));
vi.mock("../list.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../list.js")>()),
  getAllFlowTriggerSubscriptions: async ({ workspaceId }: { workspaceId?: string } = {}) =>
    flows.subscriptions.filter((sub) => !workspaceId || sub.workspaceId === workspaceId),
}));
vi.mock("../../projects/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../projects/store.js")>()),
  listProjectsForEntity: (_kind: string, id: string) => flows.projectsOf.get(id) ?? [],
}));

import { lookupFlowWebhookFacts, signedFlowWebhookPrincipalOf } from "./flow-webhook-facts.js";

/**
 * What a webhook's principal names, read from the flows the way the ingress
 * reads them: the request, the approval and the delivery agree on one trigger,
 * its signing item and its project.
 */

const ws = "ws-1";

const trigger = (overrides: Partial<FlowTriggerSubscription> & { declaration?: Record<string, unknown> } = {}) =>
  ({
    id: `trigger-${flows.subscriptions.length}`,
    subscriptionId: "sub",
    flowName: "gh-pr-events",
    flowPath: "/w/flows/gh-pr-events/FLOW.md",
    workspaceId: ws,
    type: "event",
    state: "active",
    registeredAt: 1,
    fireCount: 0,
    nextFireAt: null,
    ...overrides,
    declaration: {
      eventType: "webhook.fired",
      name: "github-pr",
      filter: { name: "github-pr" },
      signingSecretRef: { source: "vault", provider: "player-one", id: "item-signing" },
      ...overrides.declaration,
    },
  }) as FlowTriggerSubscription;

const principal = { workspaceId: ws, flowName: "gh-pr-events", trigger: "github-pr" };

describe("flow webhook facts", () => {
  beforeEach(() => {
    flows.subscriptions = [];
    flows.projectsOf = new Map([[ws, [{ id: "project-a" }]]]);
  });

  it("names the trigger's signing item and the project its workspace belongs to", async () => {
    flows.subscriptions = [trigger(), trigger({ flowName: "other-flow" }), trigger({ workspaceId: "ws-2" })];
    await expect(lookupFlowWebhookFacts(principal)).resolves.toEqual({
      projectId: "project-a",
      signingItemIds: ["item-signing"],
    });
  });

  it("reads an old-compiled ref the way the ingress verifies with it", async () => {
    flows.subscriptions = [
      trigger({ declaration: { signingSecretRef: { source: "vault", provider: "easy", id: "item-old" } } }),
    ];
    await expect(lookupFlowWebhookFacts(principal)).resolves.toMatchObject({ signingItemIds: ["item-old"] });
  });

  it("finds nothing for a trigger the generic route would not fire", async () => {
    flows.subscriptions = [
      trigger({ declaration: { name: "other", filter: { name: "other" } } }),
      trigger({ declaration: { providerId: "github" } }),
      trigger({ declaration: { eventType: "channel.message" } }),
    ];
    await expect(lookupFlowWebhookFacts(principal)).resolves.toBeNull();
  });

  it("reports an unsigned trigger and a workspace in two projects as they are", async () => {
    flows.subscriptions = [trigger({ declaration: { signingSecretRef: undefined } })];
    flows.projectsOf.set(ws, [{ id: "project-a" }, { id: "project-b" }]);
    await expect(lookupFlowWebhookFacts(principal)).resolves.toEqual({ projectId: undefined, signingItemIds: [] });
  });

  it("gives flow_triggers_list a principal only for a signed webhook trigger", () => {
    expect(signedFlowWebhookPrincipalOf(trigger({ flowName: "gh:pr" }))).toBe("flow-webhook:ws-1:gh%3Apr:github-pr");
    expect(signedFlowWebhookPrincipalOf(trigger({ declaration: { signingSecretRef: undefined } }))).toBeNull();
    expect(signedFlowWebhookPrincipalOf(trigger({ declaration: { eventType: "cron.tick" } }))).toBeNull();
    expect(signedFlowWebhookPrincipalOf(trigger({ declaration: { name: undefined, filter: {} } }))).toBeNull();
  });
});
