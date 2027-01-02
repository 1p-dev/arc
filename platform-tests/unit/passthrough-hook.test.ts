import { beforeEach, describe, expect, it, vi } from "vitest";

const notifySiteAssist = vi.hoisted(() => vi.fn());

// The double follows the code: the installer is a runtime module now and
// imports the registry directly, so a mock of the seam would be inert and the
// real notification would be minted against a real database.
vi.mock("../../runtime/src/channels/operator/registry.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isOperatorNoticeCoolingDown: () => false,
  notifySiteAssist,
}));

import { installPassthroughHook } from "../../runtime/src/gateway/passthrough-hooks.js";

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

  it("asks Player One to repair generic passthrough routing", async () => {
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
      buttonLabel: "Fix with Arc",
      dedupeKey: "system:passthrough-missing-model",
      source: {
        kind: "agent",
        agentId: "passthrough",
        sessionKey: "agent:passthrough:openai:indexing",
      },
      urgency: "urgent",
      reason: "Background services model is unavailable.",
    });
  });

  it("registers exactly the two hooks it documents (C3, C4)", () => {
    // Chunk 16 moves this installer. The passthrough reaper owns stale-session
    // cleanup; a third hook here would be a regression to the approach that
    // left thousands of orphan transcripts.
    expect(Object.keys(installHooks()).toSorted()).toEqual([
      "agent_end",
      "before_model_resolve",
    ]);
  });

  it("routes a provider test to the requested model with failover off (C3)", () => {
    const handlers = installHooks();

    expect(
      handlers.before_model_resolve(
        {},
        { agentId: "passthrough", sessionKey: "agent:passthrough:test:openai/gpt-4o-mini" },
      ),
    ).toEqual({
      providerOverride: "openai",
      modelOverride: "gpt-4o-mini",
      disableFailover: true,
    });
  });

  it("keeps everything after the first slash as the model id (C3)", () => {
    const handlers = installHooks();

    expect(
      handlers.before_model_resolve(
        {},
        { agentId: "passthrough", sessionKey: "agent:passthrough:test:openrouter/meta/llama-3.1" },
      ),
    ).toMatchObject({ providerOverride: "openrouter", modelOverride: "meta/llama-3.1" });
  });

  it.each([
    ["another agent on a test-shaped key", "main", "agent:passthrough:test:openai/gpt-4o"],
    ["no slash in the suffix", "passthrough", "agent:passthrough:test:openai"],
    ["an empty provider half", "passthrough", "agent:passthrough:test:/gpt-4o"],
    ["an empty model half", "passthrough", "agent:passthrough:test:openai/"],
    ["a plain passthrough session", "passthrough", "agent:passthrough:openai:indexing"],
  ])("declines to override for %s (C3)", (_label, agentId, sessionKey) => {
    expect(installHooks().before_model_resolve({}, { agentId, sessionKey })).toBeUndefined();
  });

  it("tolerates a missing session key (C3)", () => {
    expect(installHooks().before_model_resolve({}, { agentId: "passthrough" })).toBeUndefined();
  });

  it("stays silent on a provider-test session even when it fails terminally (C4)", async () => {
    const handlers = installHooks();

    await handlers.agent_end(
      {
        messages: [],
        success: false,
        terminal: true,
        failureReason: "model_not_found",
        implicitModel: true,
      },
      { agentId: "passthrough", sessionKey: "agent:passthrough:test:openai/gpt-4o" },
    );

    expect(notifySiteAssist).not.toHaveBeenCalled();
  });

  it("stays silent for another agent, and for a successful passthrough turn (C4)", async () => {
    const handlers = installHooks();
    const failure = {
      messages: [],
      success: false,
      terminal: true,
      failureReason: "model_not_found",
      implicitModel: true,
    };

    await handlers.agent_end(failure, {
      agentId: "main",
      sessionKey: "agent:main:openai:chat",
    });
    await handlers.agent_end(
      { ...failure, success: true },
      { agentId: "passthrough", sessionKey: "agent:passthrough:openai:indexing" },
    );

    expect(notifySiteAssist).not.toHaveBeenCalled();
  });

  it("omits the session key from the source when there is none (C4)", async () => {
    const handlers = installHooks();

    await handlers.agent_end(
      {
        messages: [],
        success: false,
        terminal: true,
        failureReason: "model_not_found",
        implicitModel: true,
      },
      { agentId: "passthrough" },
    );

    expect(notifySiteAssist).toHaveBeenCalledOnce();
    expect(
      (notifySiteAssist.mock.calls[0][0] as { source: { sessionKey?: string } }).source.sessionKey,
    ).toBeUndefined();
  });

  it("logs a failing notification rather than raising out of the hook (C4)", async () => {
    notifySiteAssist.mockRejectedValueOnce(new Error("bell unavailable"));
    const errors: string[] = [];
    const handlers: Record<string, HookHandler> = {};
    installPassthroughHook({
      on: vi.fn((name: string, handler: HookHandler) => {
        handlers[name] = handler;
      }),
      logger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: (message: string) => errors.push(message),
      },
    } as never);

    await expect(
      handlers.agent_end(
        {
          messages: [],
          success: false,
          terminal: true,
          failureReason: "model_not_found",
          implicitModel: true,
        },
        { agentId: "passthrough", sessionKey: "agent:passthrough:openai:indexing" },
      ),
    ).resolves.toBeUndefined();

    expect(errors).toEqual([
      "passthrough: failed to create missing-model alert: Error: bell unavailable",
    ]);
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
