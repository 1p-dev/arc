import { describe, expect, it } from "vitest";
import { authorizeVaultAction, authorizeVaultCapability } from "./policy.js";
import { PROCESS_INSPECTION_CAPABILITY } from "./types.js";
import type { VaultAuthorizationContext, VaultCapabilityGrant, VaultGrant } from "./types.js";

const context = (overrides: Partial<VaultAuthorizationContext> = {}): VaultAuthorizationContext => ({
  principalType: "agent",
  principalId: "worker-a",
  agentId: "worker-a",
  projectId: "project-a",
  sessionKey: "session-a",
  consumer: "agent-tool",
  purpose: "provider request",
  ...overrides,
});

const grant = (overrides: Partial<VaultGrant>): VaultGrant => ({
  id: "grant-a",
  itemId: "item-a",
  principalType: "agent",
  principalId: "worker-a",
  projectId: "project-a",
  effect: "allow",
  actions: ["discover", "use"],
  createdBy: { principalType: "agent", principalId: "main", projectId: "project-a" },
  createdAt: 1,
  ...overrides,
});

/**
 * #530. A flow run's agent session is minted per call and, before the fix, was
 * never assigned to the run's execution Project, so this context arrived
 * carrying the Default Project. These two pin the boundary the fix moves and
 * the boundary it must not move.
 */
describe("vault policy: a run is judged by the Project it carries", () => {
  const projectGrant = grant({
    principalType: "project",
    principalId: "project-flow",
    projectId: "project-flow",
    actions: ["discover", "use"],
  });

  it("allows use when the caller carries the Project the item is shared to", () => {
    expect(authorizeVaultAction([projectGrant], "use", context({ projectId: "project-flow" }))).toBe(true);
  });

  it("still refuses use when the item is not shared to the Project the caller carries", () => {
    // The half that shows binding the session widened nothing: a bound run is
    // judged by its own Project, and a grant to some other Project still fails.
    expect(authorizeVaultAction([projectGrant], "use", context({ projectId: "project-other" }))).toBe(false);
    expect(
      authorizeVaultAction([projectGrant], "use", context({ projectId: "00000000-0000-0000-0000-000000000000" })),
    ).toBe(false);
    expect(authorizeVaultAction([projectGrant], "use", context({ projectId: undefined }))).toBe(false);
  });
});

describe("vault policy", () => {
  it("requires an explicit scoped grant for ordinary-agent discovery and use", () => {
    expect(authorizeVaultAction([], "discover", context())).toBe(false);
    expect(authorizeVaultAction([grant({ actions: ["discover"] })], "discover", context())).toBe(true);
    expect(authorizeVaultAction([], "use", context())).toBe(false);
  });

  it("gives the operator and main agent central management authority", () => {
    expect(authorizeVaultAction([], "delete", context({ principalType: "operator", operator: true }))).toBe(true);
    expect(authorizeVaultAction([], "discover", context({ mainAgent: true }))).toBe(true);
    expect(authorizeVaultAction([], "manage", context({ mainAgent: true }))).toBe(false);
    expect(authorizeVaultAction([], "use", context({ mainAgent: true }))).toBe(false);
    expect(authorizeVaultAction([], "read", context({ mainAgent: true }))).toBe(false);
    expect(
      authorizeVaultAction(
        [grant({ principalType: "main-agent", principalId: undefined, actions: ["use"] })],
        "use",
        context({ mainAgent: true }),
      ),
    ).toBe(true);
  });

  it("matches named-agent and project grants without copying inheritance", () => {
    expect(authorizeVaultAction([grant({})], "use", context())).toBe(true);
    expect(
      authorizeVaultAction(
        [grant({ principalType: "project", principalId: "project-a" })],
        "discover",
        context({ principalId: "worker-b", agentId: "worker-b" }),
      ),
    ).toBe(true);
  });

  it("evaluates the all-trusted-agents audience dynamically", () => {
    const audience = grant({
      principalType: "trusted-agents",
      principalId: undefined,
      projectId: undefined,
    });
    expect(
      authorizeVaultAction([audience], "use", context({ principalId: "future-worker", agentId: "future-worker" })),
    ).toBe(true);
  });

  it("hard-denies sandboxed and passthrough agents despite broad grants", () => {
    const audience = grant({ principalType: "trusted-agents", principalId: undefined });
    expect(authorizeVaultAction([audience], "use", context({ sandboxed: true }))).toBe(false);
    expect(authorizeVaultAction([audience], "discover", context({ passthrough: true }))).toBe(false);
    expect(authorizeVaultAction([], "manage", context({ mainAgent: true, sandboxed: true }))).toBe(false);
  });

  it("keeps integration use separate from agent discovery and reading", () => {
    const integrationGrant = grant({
      principalType: "integration",
      principalId: "image:openai",
      actions: ["use"],
    });
    const integrationContext = context({
      principalType: "integration",
      principalId: "image:openai",
      agentId: undefined,
      consumer: "image:openai",
      sandboxed: true,
    });

    expect(authorizeVaultAction([integrationGrant], "use", integrationContext)).toBe(true);
    expect(authorizeVaultAction([integrationGrant], "discover", integrationContext)).toBe(false);
    expect(authorizeVaultAction([integrationGrant], "read", integrationContext)).toBe(false);
  });

  it("requires an explicit read action even when use is granted", () => {
    expect(authorizeVaultAction([grant({ actions: ["use"] })], "read", context())).toBe(false);
    expect(authorizeVaultAction([grant({ actions: ["read"] })], "read", context())).toBe(true);
  });

  it("lets a scoped deny override a project allow", () => {
    const projectGrant = grant({
      id: "project-allow",
      principalType: "project",
      principalId: "project-a",
      projectId: "project-a",
    });
    const block = grant({ id: "agent-block", effect: "deny", actions: ["use"] });
    expect(authorizeVaultAction([projectGrant, block], "use", context())).toBe(false);
  });

  it("ignores expired grants", () => {
    expect(authorizeVaultAction([grant({ expiresAt: 99 })], "use", context(), { now: 100 })).toBe(false);
  });
});

/**
 * A capability is a gateway behaviour with no material and no item, decided by
 * the same evaluator an item's grants are decided by. What it deliberately does
 * NOT have is either shortcut that sits above that evaluator for an item: no
 * operator bypass and no Main shortcut, because nobody holds a capability that
 * an operator has not granted.
 */
describe("vault policy: capability resource", () => {
  const capabilityGrant = (overrides: Partial<VaultCapabilityGrant> = {}): VaultCapabilityGrant => ({
    id: "capability-grant-a",
    capabilityId: PROCESS_INSPECTION_CAPABILITY,
    principalType: "agent",
    principalId: "worker-a",
    projectId: "project-a",
    effect: "allow",
    createdBy: { principalType: "operator", principalId: "operator-ui" },
    createdAt: 1,
    ...overrides,
  });

  const authorize = (grants: VaultCapabilityGrant[], ctx = context(), options?: { now?: number }) =>
    authorizeVaultCapability(grants, PROCESS_INSPECTION_CAPABILITY, ctx, options ?? {});

  it("holds nobody by default", () => {
    expect(authorize([])).toBe(false);
    expect(authorize([], context({ mainAgent: true }))).toBe(false);
    expect(authorize([], context({ principalType: "operator", operator: true }))).toBe(false);
  });

  it("allows the agent the operator granted, in the project it was granted for", () => {
    expect(authorize([capabilityGrant()])).toBe(true);
    expect(authorize([capabilityGrant()], context({ projectId: "project-b" }))).toBe(false);
    expect(authorize([capabilityGrant()], context({ agentId: "worker-b", principalId: "worker-b" }))).toBe(false);
  });

  it("lets a deny beat an allow, whatever order they are in", () => {
    const block = capabilityGrant({ id: "block", effect: "deny" });
    expect(authorize([capabilityGrant(), block])).toBe(false);
    expect(authorize([block, capabilityGrant()])).toBe(false);
  });

  it("lets a scoped deny beat a global trusted-agents allow", () => {
    const everyone = capabilityGrant({
      id: "everyone",
      principalType: "trusted-agents",
      principalId: undefined,
      projectId: undefined,
    });
    const block = capabilityGrant({ id: "block", effect: "deny" });
    expect(authorize([everyone])).toBe(true);
    expect(authorize([everyone, block])).toBe(false);
  });

  it("refuses a sandboxed or passthrough agent whatever the grants say", () => {
    expect(authorize([capabilityGrant()], context({ sandboxed: true }))).toBe(false);
    expect(authorize([capabilityGrant()], context({ passthrough: true }))).toBe(false);
  });

  it("ignores a grant for another capability", () => {
    const other = capabilityGrant({ capabilityId: "capability:other" as never });
    expect(authorize([other])).toBe(false);
  });

  it("ignores expired grants", () => {
    expect(authorize([capabilityGrant({ expiresAt: 99 })], context(), { now: 100 })).toBe(false);
    expect(authorize([capabilityGrant({ expiresAt: 101 })], context(), { now: 100 })).toBe(true);
  });

  it("treats an unscoped grant as every project, as an item grant does", () => {
    const global = capabilityGrant({ projectId: undefined });
    expect(authorize([global], context({ projectId: "project-z" }))).toBe(true);
  });
});
