import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { resolveAgentIdFromModel, resolveGatewayRequestContext, resolveQualifiedModelOverride } from "./http-utils.js";
import { requestNamesAModel } from "./served-model-label.js";

function createReq(headers: Record<string, string> = {}): IncomingMessage {
  return { headers } as IncomingMessage;
}

describe("resolveGatewayRequestContext", () => {
  it("uses normalized x-player-one-message-channel when enabled", () => {
    const result = resolveGatewayRequestContext({
      req: createReq({ "x-player-one-message-channel": " Custom-Channel " }),
      model: "player-one",
      sessionPrefix: "openai",
      defaultMessageChannel: "webchat",
      useMessageChannelHeader: true,
    });

    expect(result.messageChannel).toBe("custom-channel");
  });

  it("uses default messageChannel when header support is disabled", () => {
    const result = resolveGatewayRequestContext({
      req: createReq({ "x-player-one-message-channel": "custom-channel" }),
      model: "player-one",
      sessionPrefix: "openresponses",
      defaultMessageChannel: "webchat",
      useMessageChannelHeader: false,
    });

    expect(result.messageChannel).toBe("webchat");
  });

  it("includes session prefix and user in generated session key", () => {
    const result = resolveGatewayRequestContext({
      req: createReq(),
      model: "player-one",
      user: "alice",
      sessionPrefix: "openresponses",
      defaultMessageChannel: "webchat",
    });

    expect(result.sessionKey).toContain("openresponses-user:alice");
  });

  it("reads the agent, session and channel a caller configured before the rename sends (ruling 45)", () => {
    // Literal on purpose: the header names an older webhook or hook script sends.
    const result = resolveGatewayRequestContext({
      req: createReq({
        "x-easy-agent-id": "Nova",
        "x-openclaw-session-key": "agent:nova:hook:1",
        "x-easy-message-channel": "custom-channel",
      }),
      model: "player-one",
      sessionPrefix: "openai",
      defaultMessageChannel: "webchat",
      useMessageChannelHeader: true,
    });

    expect(result).toEqual({ agentId: "nova", sessionKey: "agent:nova:hook:1", messageChannel: "custom-channel" });
  });
});

/**
 * The OpenAI-compatible agent selector. One owner: `resolveAgentIdFromModel`.
 * Every consumer of the fact -- the chat-completions surface, the responses
 * surface, the served-model label, the qualified-model override -- asks that
 * function rather than matching a prefix of its own.
 */
describe("resolveAgentIdFromModel", () => {
  it("resolves the agent from the colon form, the slash form and agent:<id>", () => {
    for (const model of ["player-one:beta", "player-one/beta", "agent:beta"]) {
      expect(resolveAgentIdFromModel(model), model).toBe("beta");
    }
  });

  it("is case-insensitive", () => {
    expect(resolveAgentIdFromModel("PLAYER-ONE:Beta")).toBe("beta");
    expect(resolveAgentIdFromModel("Player-One/Beta")).toBe("beta");
  });

  it("does not turn near misses into agents", () => {
    // The prefix is a whole segment, not a substring, and the id still has to
    // look like an id.
    expect(resolveAgentIdFromModel("player-onex:beta")).toBeUndefined();
    expect(resolveAgentIdFromModel("not-player-one:beta")).toBeUndefined();
    expect(resolveAgentIdFromModel("player-one:")).toBeUndefined();
    expect(resolveAgentIdFromModel("player-one:-beta")).toBeUndefined();
    expect(resolveAgentIdFromModel("player-one")).toBeUndefined();
    expect(resolveAgentIdFromModel("gpt-4")).toBeUndefined();
    expect(resolveAgentIdFromModel("anthropic/claude-opus-5")).toBeUndefined();
  });

  it("echoes an agent selector back rather than relabelling it with the served model", () => {
    expect(requestNamesAModel("player-one:beta")).toBe(false);
    expect(requestNamesAModel("player-one/beta")).toBe(false);
    // Control: a model request is still labelled with what served it.
    expect(requestNamesAModel("gpt-4")).toBe(true);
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
    for (const agentForm of ["player-one:beta", "player-one/beta", "agent:beta", "Player-One/Beta"]) {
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
