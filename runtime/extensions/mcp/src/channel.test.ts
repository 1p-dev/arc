import { describe, expect, it } from "vitest";
import { looksLikeMcpTarget, mcpChannelPlugin, normalizeMcpTarget } from "./channel.js";

/**
 * The coding-harness channel as the runtime sees it: something an agent can
 * send to, that sends nothing, and that no operator is asked to set up.
 */
describe("the mcp channel", () => {
  it("delivers nothing and answers with a message id, so the delivery mirror writes the row", async () => {
    const first = await mcpChannelPlugin.outbound.sendText();
    const second = await mcpChannelPlugin.outbound.sendText();

    expect(first).toMatchObject({ channel: "mcp" });
    expect(first.messageId).toMatch(/^mcp-/);
    expect(second.messageId).not.toBe(first.messageId);
    expect(mcpChannelPlugin.outbound.deliveryMode).toBe("direct");
  });

  it("has one account that is never configured, and is kept off the operator's setup cards", () => {
    // Counted as configured, it would make an install with one real channel ask
    // every send which channel it meant; running:false and configured, the
    // health monitor would restart it for ever.
    expect(mcpChannelPlugin.config.listAccountIds()).toEqual(["default"]);
    expect(mcpChannelPlugin.config.resolveAccount()).toEqual({ accountId: "default", enabled: true });
    expect(mcpChannelPlugin.config.isConfigured()).toBe(false);
    expect(mcpChannelPlugin.status.defaultRuntime).toMatchObject({ configured: false, running: false });
    expect(mcpChannelPlugin.meta.setupless).toBe(true);
    expect(mcpChannelPlugin.capabilities.chatTypes).toEqual(["direct"]);
  });

  it("takes a harness's key id as its target, with or without a prefix, and keeps its case", () => {
    expect(normalizeMcpTarget("ak_Ab-9_z")).toBe("ak_Ab-9_z");
    expect(normalizeMcpTarget(" mcp:ak_Ab-9_z ")).toBe("ak_Ab-9_z");
    expect(normalizeMcpTarget("user:ak_Ab-9_z")).toBe("ak_Ab-9_z");
    expect(looksLikeMcpTarget("ak_Ab-9_z")).toBe(true);
    expect(looksLikeMcpTarget("mcp:ak_Ab-9_z")).toBe(true);
  });

  it("refuses a name where the key id belongs, so the send fails with the hint rather than going nowhere", () => {
    expect(looksLikeMcpTarget("Claude Code (laptop)")).toBe(false);
    expect(looksLikeMcpTarget("claude")).toBe(false);
    expect(looksLikeMcpTarget("ak_with space")).toBe(false);
    expect(mcpChannelPlugin.messaging.targetResolver.hint).toContain("ak_");
  });
});
