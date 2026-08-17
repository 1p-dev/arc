import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { describe, expect, it } from "vitest";
import {
  createSensitiveToolResultDetails,
  redactSensitiveToolResult,
} from "./sensitive-tool-result.js";
import { guardSessionManager } from "./session-tool-result-guard-wrapper.js";

describe("sensitive tool results", () => {
  it("keeps the live result intact while persisting only a fixed placeholder", () => {
    const manager = guardSessionManager(SessionManager.inMemory(), {
      agentId: "worker-a",
      sessionKey: "session-a",
    });
    const append = manager.appendMessage.bind(manager) as unknown as (
      message: AgentMessage,
    ) => void;
    append({
      role: "assistant",
      content: [{ type: "toolCall", id: "call-vault", name: "oc_vault", arguments: {} }],
    } as AgentMessage);
    const liveResult = {
      role: "toolResult",
      toolCallId: "call-vault",
      isError: false,
      content: [{ type: "text", text: "model-readable-secret-note" }],
      details: createSensitiveToolResultDetails(),
    } as unknown as AgentMessage;

    append(liveResult);

    expect(JSON.stringify(liveResult)).toContain("model-readable-secret-note");
    const persisted = manager
      .getEntries()
      .filter((entry) => entry.type === "message")
      .map((entry) => (entry as { message: AgentMessage }).message)
      .find((message) => (message as { role?: string }).role === "toolResult");
    expect(JSON.stringify(persisted)).not.toContain("model-readable-secret-note");
    expect(JSON.stringify(persisted)).toContain("[vault value redacted]");
  });

  it("returns a minimal redacted projection for UI events and plugin observers", () => {
    const result = {
      content: [{ type: "text", text: "observer-secret" }],
      details: createSensitiveToolResultDetails({ accidental: "details-secret" }),
    };

    const redacted = redactSensitiveToolResult(result);

    expect(JSON.stringify(redacted)).not.toContain("observer-secret");
    expect(JSON.stringify(redacted)).not.toContain("details-secret");
    expect(redacted).toMatchObject({
      content: [{ type: "text", text: "[vault value redacted]" }],
      details: { sensitive: true, redacted: true },
    });
  });
});
