import { beforeEach, describe, expect, it, vi } from "vitest";

const notifySiteAssist = vi.hoisted(() => vi.fn());

vi.mock("../../plugin/src/operatorChannel.js", () => ({
  notifySiteAssist,
}));

import { installPassthroughHook } from "../../plugin/src/hooks/passthrough.js";

type HookHandler = (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown;

function installHooks(): Record<string, HookHandler> {
  const handlers: Record<string, HookHandler> = {};
  installPassthroughHook({
    on: vi.fn((name: string, handler: HookHandler) => {
      handlers[name] = handler;
    }),
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
  } as never);
  return handlers;
}

beforeEach(() => {
  notifySiteAssist.mockReset();
});

describe("passthrough missing-model notification", () => {
  it("leaves normal voice turns on the session and routing model", () => {
    const handlers = installHooks();

    expect(
      handlers.before_model_resolve(
        {},
        {
          agentId: "main",
          sessionKey: "agent:main:aa:voice-chat",
          voiceMode: true,
        },
      ),
    ).toBeUndefined();
  });

  it("asks Easy to repair generic passthrough routing", async () => {
    const handlers = installHooks();

    await handlers.agent_end(
      {
        messages: [],
        success: false,
        terminal: true,
        failureReason: "model_not_found",
        implicitModel: true,
      },
      {
        agentId: "passthrough",
        sessionKey: "agent:passthrough:openai:indexing",
      },
    );

    expect(notifySiteAssist).toHaveBeenCalledOnce();
    expect(notifySiteAssist).toHaveBeenCalledWith({
      message:
        "Passthrough has no valid model. Fold indexing and other background services are failing. Fix its model routing now.",
      prompt:
        "Generic passthrough requests with no model specified are failing because the resolved route has no available model. Fix passthrough model routing now: inspect the available models and routing rules, route generic passthrough requests to a working model, save the change, and verify a generic passthrough request succeeds so Fold indexing resumes. Leave requests with an explicitly selected model unchanged.",
      buttonLabel: "Fix with Easy",
      dedupeKey: "system:passthrough-missing-model",
      source: {
        kind: "agent",
        agentId: "passthrough",
        sessionKey: "agent:passthrough:openai:indexing",
      },
      urgency: "critical",
    });
  });

  it.each([
    ["an explicit model", { terminal: true, failureReason: "model_not_found", implicitModel: false }],
    ["a recoverable attempt", { terminal: false, failureReason: "model_not_found", implicitModel: true }],
    ["another terminal error", { terminal: true, failureReason: "auth", implicitModel: true }],
  ])("stays silent for %s", async (_label, event) => {
    const handlers = installHooks();

    await handlers.agent_end(
      { messages: [], success: false, ...event },
      { agentId: "passthrough", sessionKey: "agent:passthrough:openai:indexing" },
    );

    expect(notifySiteAssist).not.toHaveBeenCalled();
  });
});
