import { describe, expect, it } from "vitest";
import { evaluateResourceAccess } from "./evaluator.js";
import type { ResourceAccessGrant } from "./types.js";

type Action = "find" | "use";
type Principal = "agent" | "project";

function grant(
  overrides: Partial<ResourceAccessGrant<Action, "secret", Principal>> = {},
): ResourceAccessGrant<Action, "secret", Principal> {
  return {
    id: "grant-1",
    resource: { kind: "secret", id: "secret-1" },
    principal: { type: "agent", id: "agent-1", projectId: "project-1" },
    effect: "allow",
    actions: ["find", "use"],
    createdAt: 1,
    ...overrides,
  };
}

const principalMatches = (
  principal: ResourceAccessGrant<string, string, Principal>["principal"],
  context: { principalType: Principal; principalId: string; projectId?: string },
) =>
  principal.type === "project"
    ? principal.id === context.projectId
    : principal.type === context.principalType && principal.id === context.principalId;

describe("resource access evaluator", () => {
  it("matches both the principal and its project scope", () => {
    expect(
      evaluateResourceAccess(
        [grant()],
        "use",
        { principalType: "agent", principalId: "agent-1", projectId: "project-1" },
        { principalMatches },
      ).allowed,
    ).toBe(true);
    expect(
      evaluateResourceAccess(
        [grant()],
        "use",
        { principalType: "agent", principalId: "agent-1", projectId: "project-2" },
        { principalMatches },
      ).allowed,
    ).toBe(false);
  });

  it("lets a specific deny override a broader allow", () => {
    const grants = [
      grant({ id: "allow-project", principal: { type: "project", id: "project-1" } }),
      grant({ id: "deny-agent", effect: "deny", actions: ["use"] }),
    ];
    const decision = evaluateResourceAccess(
      grants,
      "use",
      { principalType: "agent", principalId: "agent-1", projectId: "project-1" },
      {
        principalMatches: (principal, context) =>
          principal.type === "project"
            ? principal.id === context.projectId
            : principal.id === context.principalId,
      },
    );
    expect(decision).toMatchObject({ allowed: false, effect: "deny" });
  });

  it("ignores expired grants", () => {
    expect(
      evaluateResourceAccess(
        [grant({ expiresAt: 10 })],
        "use",
        { principalType: "agent", principalId: "agent-1", projectId: "project-1" },
        { now: 10, principalMatches },
      ).allowed,
    ).toBe(false);
  });
});
