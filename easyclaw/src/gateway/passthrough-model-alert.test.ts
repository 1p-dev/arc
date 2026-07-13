import { afterEach, describe, expect, it, vi } from "vitest";
import { FailoverError } from "../agents/failover-error.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../plugins/hooks.test-helpers.js";
import { reportImplicitPassthroughModelFailure } from "./passthrough-model-alert.js";

afterEach(() => {
  resetGlobalHookRunner();
});

describe("implicit passthrough model failure reporting", () => {
  it("emits one terminal agent event for an omitted or blank model", async () => {
    const handler = vi.fn();
    initializeGlobalHookRunner(createMockPluginRegistry([{ hookName: "agent_end", handler }]));
    const error = new FailoverError("Unknown model: missing/example", {
      reason: "model_not_found",
      provider: "missing",
      model: "example",
    });

    const reported = await reportImplicitPassthroughModelFailure({
      requestedModel: "   ",
      agentId: "passthrough",
      sessionKey: "agent:passthrough:openai:indexing",
      messageChannel: "webchat",
      error,
    });

    expect(reported).toBe(true);
    expect(handler).toHaveBeenCalledOnce();
    expect(handler).toHaveBeenCalledWith(
      {
        messages: [],
        success: false,
        error: "Unknown model: missing/example",
        terminal: true,
        failureReason: "model_not_found",
        implicitModel: true,
      },
      {
        agentId: "passthrough",
        sessionKey: "agent:passthrough:openai:indexing",
        sessionId: "agent:passthrough:openai:indexing",
        messageProvider: "webchat",
        channelId: "webchat",
      },
    );
  });

  it.each([
    ["an explicit model", "agent:passthrough", "passthrough", "model_not_found"],
    ["another agent", undefined, "main", "model_not_found"],
    ["another failure reason", undefined, "passthrough", "auth"],
  ])("does not report %s", async (_label, requestedModel, agentId, reason) => {
    const handler = vi.fn();
    initializeGlobalHookRunner(createMockPluginRegistry([{ hookName: "agent_end", handler }]));
    const error = new FailoverError("failed", {
      reason: reason as "model_not_found" | "auth",
    });

    const reported = await reportImplicitPassthroughModelFailure({
      requestedModel,
      agentId,
      sessionKey: `agent:${agentId}:openai:test`,
      messageChannel: "webchat",
      error,
    });

    expect(reported).toBe(false);
    expect(handler).not.toHaveBeenCalled();
  });
});
