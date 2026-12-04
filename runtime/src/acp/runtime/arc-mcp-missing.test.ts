import { describe, expect, it } from "vitest";
import {
  ARC_MCP_MISSING_LEAD,
  arcMcpMissingError,
  arcMcpMissingMessage,
  isArcMcpMissingMessage,
} from "./arc-mcp-missing.js";

describe("arcMcpMissingMessage", () => {
  it("names the harness, computer, missing tools, and next step", () => {
    const text = arcMcpMissingMessage({ harnessDisplayName: "Antigravity CLI", computerName: "host.example.com-wsl" });
    expect(text.startsWith(ARC_MCP_MISSING_LEAD)).toBe(true);
    expect(isArcMcpMissingMessage(text)).toBe(true);
    expect(text).toContain("Antigravity CLI on host.example.com-wsl");
    expect(text).toContain("journal, context_search, manager_respond, teammate");
    expect(text).toContain("Sidekick");
    expect(text).toContain("Send the message again");
  });

  it("omits paired-computer wording for a local gateway session", () => {
    const text = arcMcpMissingMessage({ harnessDisplayName: "Codex" });
    expect(text).toContain("Codex after retrying once");
    expect(text).toContain("gateway's MCP relay");
    expect(text).not.toContain("Sidekick");
  });

  it("builds an ACP_SESSION_INIT_FAILED error carrying the message", () => {
    const err = arcMcpMissingError({ harnessDisplayName: "Antigravity CLI", computerName: "host.example.com-wsl" });
    expect(err.code).toBe("ACP_SESSION_INIT_FAILED");
    expect(isArcMcpMissingMessage(err.message)).toBe(true);
    expect(isArcMcpMissingMessage("some other error")).toBe(false);
  });
});
