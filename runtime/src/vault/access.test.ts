import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentLocalResourcePrincipal } from "../canon/agent-local-resource-principal.js";

const resolvePrincipalMock = vi.hoisted(() =>
  vi.fn<(agentId: string | null | undefined, opts?: { sessionKey?: string | null }) => AgentLocalResourcePrincipal>(
    () => "local",
  ),
);

vi.mock("../agents/policy/local-resource-principal.js", () => ({
  resolveAgentLocalResourcePrincipal: resolvePrincipalMock,
}));

const { isVaultAgentSurfaceAllowed } = await import("./access.js");

describe("isVaultAgentSurfaceAllowed", () => {
  beforeEach(() => {
    resolvePrincipalMock.mockReset();
    resolvePrincipalMock.mockReturnValue("local");
  });

  it("passes a trimmed string sessionKey to resolveAgentLocalResourcePrincipal", () => {
    expect(isVaultAgentSurfaceAllowed({ agentId: "main", sessionKey: "  agent:main:main  " })).toBe(true);
    expect(resolvePrincipalMock).toHaveBeenCalledWith("main", { sessionKey: "agent:main:main" });
  });

  it("treats non-string or blank sessionKey values as undefined", () => {
    const cases: unknown[] = [undefined, null, "", "   ", 123, true, { key: "agent:main:main" }];
    for (const sessionKey of cases) {
      resolvePrincipalMock.mockClear();
      resolvePrincipalMock.mockReturnValue("sandboxed");
      expect(isVaultAgentSurfaceAllowed({ agentId: "main", sessionKey })).toBe(false);
      expect(resolvePrincipalMock).toHaveBeenCalledWith("main", { sessionKey: undefined });
    }
  });
});
