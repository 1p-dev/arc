import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { resolveGatewayRequestContext, resolveQualifiedModelOverride } from "./http-utils.js";

function createReq(headers: Record<string, string> = {}): IncomingMessage {
  return { headers } as IncomingMessage;
}

describe("resolveGatewayRequestContext", () => {
  it("uses normalized x-player-one-message-channel when enabled", () => {
    const result = resolveGatewayRequestContext({
      req: createReq({ "x-player-one-message-channel": " Custom-Channel " }),
      model: "openclaw",
      sessionPrefix: "openai",
      defaultMessageChannel: "webchat",
      useMessageChannelHeader: true,
    });

    expect(result.messageChannel).toBe("custom-channel");
  });

  it("uses default messageChannel when header support is disabled", () => {
    const result = resolveGatewayRequestContext({
      req: createReq({ "x-player-one-message-channel": "custom-channel" }),
      model: "openclaw",
      sessionPrefix: "openresponses",
      defaultMessageChannel: "webchat",
      useMessageChannelHeader: false,
    });

    expect(result.messageChannel).toBe("webchat");
  });

  it("includes session prefix and user in generated session key", () => {
    const result = resolveGatewayRequestContext({
      req: createReq(),
      model: "openclaw",
      user: "alice",
      sessionPrefix: "openresponses",
      defaultMessageChannel: "webchat",
    });

    expect(result.sessionKey).toContain("openresponses-user:alice");
  });
});

/**
 * #562. The single owner of "did the caller name a model, or an agent?" for both
 * OpenAI-compatible surfaces. It exists because reading the shape alone gets
 * `player-one/beta` wrong, and getting that wrong routes an agent to a provider.
 */
describe("resolveQualifiedModelOverride", () => {
  it("splits a provider-qualified model on the FIRST slash", () => {
    expect(resolveQualifiedModelOverride("anthropic/claude-fable-5")).toEqual({
      provider: "anthropic",
      model: "claude-fable-5",
    });
    // Model ids carry slashes of their own; only the provider is split off.
    expect(resolveQualifiedModelOverride("openrouter/meta/llama-3")).toEqual({
      provider: "openrouter",
      model: "meta/llama-3",
    });
    expect(resolveQualifiedModelOverride("  anthropic / claude-fable-5  ")).toEqual({
      provider: "anthropic",
      model: "claude-fable-5",
    });
  });

  it("yields to an agent selector in both of its forms", () => {
    // The slash form is the trap: it names an agent and reads as a provider.
    for (const agentForm of ["openclaw:beta", "player-one/beta", "agent:beta", "PlayerOne/Beta"]) {
      expect(resolveQualifiedModelOverride(agentForm), agentForm).toBeUndefined();
    }
  });

  it("is not an override when no provider is named", () => {
    // Keeps a bare `gpt-4` falling through to the default agent, which is what
    // holds this change off callers sending unqualified OpenAI model names.
    for (const notQualified of [undefined, "", "   ", "gpt-4", "/leading", "trailing/", "a/  "]) {
      expect(resolveQualifiedModelOverride(notQualified), String(notQualified)).toBeUndefined();
    }
  });
});
