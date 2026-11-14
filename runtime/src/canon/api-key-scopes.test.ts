import { describe, expect, it } from "vitest";
import { API_KEY_SCOPES, isApiKeyScope, isMcpScope, MCP_SCOPES } from "./api-key-scopes.js";

describe("the API-key scope vocabulary", () => {
  it("holds the three service scopes and the seven MCP scopes, nothing else", () => {
    expect([...API_KEY_SCOPES]).toEqual([
      "completions",
      "history.read",
      "phone-line",
      "mcp.read",
      "mcp.chat",
      "mcp.decide",
      "mcp.notify",
      "mcp.memory",
      "mcp.model",
      "mcp.owner",
    ]);
  });

  it("tells an MCP scope from a service scope and refuses anything else", () => {
    for (const scope of MCP_SCOPES) {
      expect(isMcpScope(scope)).toBe(true);
      expect(isApiKeyScope(scope)).toBe(true);
    }
    expect(isMcpScope("completions")).toBe(false);
    expect(isApiKeyScope("completions")).toBe(true);
    expect(isApiKeyScope("operator.admin")).toBe(false);
    expect(isMcpScope("mcp.admin")).toBe(false);
    expect(isApiKeyScope(undefined)).toBe(false);
  });
});
