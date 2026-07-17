import { describe, expect, it } from "vitest";
import { authorizeVaultAction } from "./policy.js";
import type { VaultAuthorizationContext, VaultGrant } from "./types.js";

const context = (
  overrides: Partial<VaultAuthorizationContext> = {},
): VaultAuthorizationContext => ({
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
  actions: ["discover", "use"],
  createdAt: 1,
  ...overrides,
});

describe("vault policy", () => {
  it("lets trusted agents discover metadata but keeps use explicitly granted", () => {
    expect(authorizeVaultAction([], "discover", context())).toBe(false);
    expect(authorizeVaultAction([], "discover", context(), { itemProjectId: "project-a" })).toBe(
      true,
    );
    expect(authorizeVaultAction([], "discover", context(), { itemProjectId: "project-b" })).toBe(
      false,
    );
    expect(
      authorizeVaultAction([grant({ actions: ["discover"] })], "discover", context(), {
        itemProjectId: "project-b",
      }),
    ).toBe(true);
    expect(authorizeVaultAction([], "use", context())).toBe(false);
  });

  it("gives the operator and main agent central management authority", () => {
    expect(
      authorizeVaultAction([], "delete", context({ principalType: "operator", operator: true })),
    ).toBe(true);
    expect(authorizeVaultAction([], "manage", context({ mainAgent: true }))).toBe(true);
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
    const audience = grant({ principalType: "trusted-agents", principalId: undefined });
    expect(
      authorizeVaultAction(
        [audience],
        "use",
        context({ principalId: "future-worker", agentId: "future-worker" }),
      ),
    ).toBe(true);
  });

  it("hard-denies sandboxed and passthrough agents despite broad grants", () => {
    const audience = grant({ principalType: "trusted-agents", principalId: undefined });
    expect(authorizeVaultAction([audience], "use", context({ sandboxed: true }))).toBe(false);
    expect(authorizeVaultAction([audience], "discover", context({ passthrough: true }))).toBe(
      false,
    );
    expect(authorizeVaultAction([], "manage", context({ mainAgent: true, sandboxed: true }))).toBe(
      false,
    );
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

  it("ignores expired grants", () => {
    expect(authorizeVaultAction([grant({ expiresAt: 99 })], "use", context(), { now: 100 })).toBe(
      false,
    );
  });
});
