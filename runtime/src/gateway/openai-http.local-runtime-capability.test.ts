import type { IncomingMessage } from "node:http";
import { beforeEach, describe, expect, it } from "vitest";
import {
  clearLocalRuntimeGatewayCapabilitiesForTest,
  issueLocalRuntimeGatewayCapability,
  LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS,
} from "./local-runtime-capability.js";
import { resolveOpenAiRequestExecutionContext } from "./openai-http.js";

function makeRequest(): IncomingMessage {
  return {
    headers: {
      "x-player-one-agent-id": "main",
      "x-player-one-session-key": "agent:main:attacker-selected",
      "x-player-one-message-channel": "voicewake",
      "x-player-one-routing-surface": "voice",
    },
  } as unknown as IncomingMessage;
}

describe("OpenAI HTTP local runtime capability identity", () => {
  beforeEach(() => {
    clearLocalRuntimeGatewayCapabilitiesForTest();
  });

  it("pins non-proxy requests to the issued agent and session", () => {
    const issued = issueLocalRuntimeGatewayCapability({
      agentId: "worker-1",
      projectId: "project-1",
      sessionKey: "agent:worker-1:issued-session",
      allowedHttpOperations: [LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS.V1_CHAT_COMPLETIONS],
      runtimeIdentity: "player-one-agent-22001",
      runtimeUid: 22_001,
    });

    const context = resolveOpenAiRequestExecutionContext({
      req: makeRequest(),
      requestedModel: "agent:main",
      user: "attacker-selected",
      clientTag: "spoofed-client",
      localRuntimeCapability: issued.capability,
    });

    // Exhaustive on purpose: the capability must pin identity and leak nothing
    // extra. allowCatalogModelOverride is a second, narrower override switch and
    // must also be denied; provider/modelOverride stay unset for a pinned agent.
    expect(context).toEqual({
      model: "agent:worker-1",
      proxyMode: false,
      agentId: "worker-1",
      sessionKey: "agent:worker-1:issued-session",
      messageChannel: "webchat",
      routingSurface: "cli",
      senderIsOwner: false,
      allowModelOverride: false,
      allowCatalogModelOverride: false,
      modelOverride: undefined,
      provider: undefined,
    });
    expect(Object.isFrozen(issued.capability)).toBe(true);
    expect(JSON.stringify({ context, capability: issued.capability })).not.toContain(issued.token);
  });

  it("keeps claw proxy mode on passthrough and ignores attacker-selected identity headers", () => {
    const issued = issueLocalRuntimeGatewayCapability({
      agentId: "worker-1",
      projectId: "project-1",
      sessionKey: "agent:worker-1:issued-session",
      allowedHttpOperations: [LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS.V1_CHAT_COMPLETIONS],
    });

    const context = resolveOpenAiRequestExecutionContext({
      req: makeRequest(),
      requestedModel: "openai/proxy",
      user: "attacker-selected",
      clientTag: "spoofed-client",
      localRuntimeCapability: issued.capability,
    });

    expect(context.model).toBe("openai/proxy");
    expect(context.proxyMode).toBe(true);
    expect(context.agentId).toBe("passthrough");
    expect(context.sessionKey).toMatch(/^agent:passthrough:/);
    expect(context.sessionKey).toContain(":proxy:");
    expect(context.sessionKey).not.toContain("attacker-selected");
    expect(context.sessionKey).not.toContain("issued-session");
    expect(context.messageChannel).toBe("webchat");
    expect(context.routingSurface).toBe("cli");
    expect(context.senderIsOwner).toBe(false);
    expect(context.allowModelOverride).toBe(false);
  });
});
