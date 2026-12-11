import { describe, expect, it } from "vitest";
import {
  API_KEY_OWNER_SCOPES,
  API_KEY_SCOPES,
  hasOwnerApiKeyScope,
  isApiKeyScope,
  isMcpScope,
  isOwnerApiKeyScope,
  MCP_SCOPES,
} from "./api-key-scopes.js";

describe("the API-key scope vocabulary", () => {
  it("holds the four service scopes and the seven MCP scopes, nothing else", () => {
    expect([...API_KEY_SCOPES]).toEqual([
      "completions",
      "completions.owner",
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
    expect(isMcpScope("completions.owner")).toBe(false);
    expect(isApiKeyScope("completions.owner")).toBe(true);
    expect(isApiKeyScope("operator.admin")).toBe(false);
    expect(isMcpScope("mcp.admin")).toBe(false);
    expect(isApiKeyScope(undefined)).toBe(false);
  });

  it("recognises both owner switches and nothing else", () => {
    expect([...API_KEY_OWNER_SCOPES]).toEqual(["mcp.owner", "completions.owner"]);
    expect(isOwnerApiKeyScope("mcp.owner")).toBe(true);
    expect(isOwnerApiKeyScope("completions.owner")).toBe(true);
    expect(isOwnerApiKeyScope("completions")).toBe(false);
    expect(isOwnerApiKeyScope("mcp.chat")).toBe(false);
    expect(hasOwnerApiKeyScope(["completions"])).toBe(false);
    expect(hasOwnerApiKeyScope(["completions", "completions.owner"])).toBe(true);
    expect(hasOwnerApiKeyScope(["mcp.chat", "mcp.owner"])).toBe(true);
  });
});
