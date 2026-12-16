import type { IncomingMessage } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { buildAgentCommandInput, resolveFoldRoutingProjectId } from "./openai-http.js";

function request(headers: Record<string, string> = { "x-fold-project": "fold-north" }): IncomingMessage {
  return { headers } as unknown as IncomingMessage;
}

const trusted = {
  gatewaySecret: true,
  telephony: false,
  agentId: "passthrough",
  sessionKey: "agent:passthrough:openai:1",
};

describe("resolveFoldRoutingProjectId", () => {
  it("routes a passthrough call from the gateway's own token as the named Fold project's space", () => {
    const resolve = vi.fn(() => "p-north");
    expect(resolveFoldRoutingProjectId({ req: request(), ...trusted }, resolve)).toBe("p-north");
    expect(resolve).toHaveBeenCalledWith("fold-north");
  });

  it("ignores the header from a caller without the gateway's own secret", () => {
    const resolve = vi.fn(() => "p-north");
    expect(resolveFoldRoutingProjectId({ req: request(), ...trusted, gatewaySecret: false }, resolve)).toBeUndefined();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("ignores the header on a phone turn and on any agent but passthrough", () => {
    const resolve = vi.fn(() => "p-north");
    expect(resolveFoldRoutingProjectId({ req: request(), ...trusted, telephony: true }, resolve)).toBeUndefined();
    expect(resolveFoldRoutingProjectId({ req: request(), ...trusted, agentId: "main" }, resolve)).toBeUndefined();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("ignores the header when the turn runs in another agent's chat, whatever the request's agent", () => {
    const resolve = vi.fn(() => "p-north");
    for (const sessionKey of ["agent:main:main", "agent:team-agent:openai:1", "main"]) {
      expect(resolveFoldRoutingProjectId({ req: request(), ...trusted, sessionKey }, resolve)).toBeUndefined();
    }
    expect(resolve).not.toHaveBeenCalled();
  });

  it("routes a proxy-mode passthrough turn too", () => {
    expect(
      resolveFoldRoutingProjectId(
        { req: request(), ...trusted, sessionKey: "agent:passthrough:openai:1:proxy:2" },
        () => "p-north",
      ),
    ).toBe("p-north");
  });

  it("keeps the session's routing with no header", () => {
    const resolve = vi.fn(() => "p-north");
    expect(resolveFoldRoutingProjectId({ req: request({}), ...trusted }, resolve)).toBeUndefined();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("keeps the session's routing when the header names no routed project", () => {
    expect(resolveFoldRoutingProjectId({ req: request(), ...trusted }, () => undefined)).toBeUndefined();
  });
});

describe("buildAgentCommandInput", () => {
  const base = {
    prompt: { message: "summarise" },
    sessionKey: "agent:passthrough:openai:1",
    runId: "run-1",
    messageChannel: "webchat",
    senderIsOwner: true,
    allowModelOverride: true,
    routingSurface: "fold",
    abortSignal: new AbortController().signal,
  };

  it("carries the routed project on the run's routing context, and nothing without one", () => {
    expect(buildAgentCommandInput({ ...base, routingProjectId: "p-north" }).runContext.routing).toEqual({
      surface: "fold",
      voiceMode: undefined,
      projectId: "p-north",
    });
    expect(buildAgentCommandInput(base).runContext.routing).not.toHaveProperty("projectId");
  });
});
