/**
 * A before-tool-call block is a refusal, not a fault.
 *
 * The circuit breaker and a plugin hook say no through the same outcome, and
 * that outcome used to be thrown as a plain Error. The tool boundary reads a
 * plain Error as a fault: it logs the line at error, builds an unmarked failure
 * envelope, and the save_memory nudge renders on it. The 0.3.244 shakedown of
 * ai.host.example.com watched that on every call the breaker blocked after a
 * `tools_load` loop (abnormality 4): "distil the failure ... call
 * save_memory({ skill, lesson })" on each result, and the MANDATORY save
 * warning re-armed in the next prompt -- an instruction to write a durable
 * note about the platform doing its job. A block is the platform's answer, so
 * it carries the refusal mark, and the nudge reads the mark.
 *
 * Driven through the real seam: the wrapper, the adapter and the detector, in
 * the shape `sessions/assistant-images-hooks.ts` calls it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetDiagnosticSessionStateForTest } from "../logging/diagnostic-session-state.js";
import { getGlobalHookRunner } from "../plugins/hook-runner-global.js";
import { detectToolFailure } from "./memory/turn-failures.js";
import { toToolDefinitions } from "./pi-tool-definition-adapter.js";
import { isToolResultError } from "./pi-tool-result-error.js";
import { wrapToolWithBeforeToolCallHook } from "./pi-tools.before-tool-call.js";
import { GLOBAL_CIRCUIT_BREAKER_THRESHOLD } from "./tool-loop-detection.js";
import type { AnyAgentTool } from "./tools/common.js";
import { isThrownPlatformRefusal, TOOL_REFUSAL_RESULT_FIELD } from "./tools/tool-refusal.js";

vi.mock("../plugins/hook-runner-global.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../plugins/hook-runner-global.js")>();
  return {
    ...actual,
    getGlobalHookRunner: vi.fn(),
  };
});

const mockGetGlobalHookRunner = vi.mocked(getGlobalHookRunner);

type Result = { content: unknown; details?: Record<string, unknown> };
type ToolExecute = ReturnType<typeof toToolDefinitions>[number]["execute"];
const extensionContext = {} as Parameters<ToolExecute>[4];

/** The detector, called the way the hook calls it: the flag the boundary derives, the content and the details. */
function readAsTheHookDoes(toolName: string, result: Result) {
  return detectToolFailure({
    toolName,
    isError: isToolResultError(result),
    result: result.content,
    details: result.details,
  });
}

/** The success-shaped no-op `tools_load` answers for a tool that is already attached. */
const ALREADY_ATTACHED = {
  status: "ok",
  loaded: [],
  toolsets: [],
  alreadyPresent: ["job_list"],
  message: "Already loaded earlier in this session -- the schemas are already attached. No action needed.",
};

const LOOP_CONTEXT = {
  agentId: "main",
  sessionKey: "agent:main:sd244jobs2",
  loopDetection: { enabled: true },
};

describe("a before-tool-call block reaches the model as a refusal", () => {
  let hookRunner: {
    hasHooks: ReturnType<typeof vi.fn>;
    runBeforeToolCall: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    resetDiagnosticSessionStateForTest();
    hookRunner = {
      hasHooks: vi.fn().mockReturnValue(false),
      runBeforeToolCall: vi.fn(),
    };
    // oxlint-disable-next-line typescript/no-explicit-any
    mockGetGlobalHookRunner.mockReturnValue(hookRunner as any);
  });

  function alreadyAttachedTool() {
    const execute = vi.fn(async () => ({
      content: [{ type: "text", text: JSON.stringify(ALREADY_ATTACHED) }],
      details: ALREADY_ATTACHED,
    }));
    const wrapped = wrapToolWithBeforeToolCallHook(
      { name: "tools_load", execute } as unknown as AnyAgentTool,
      LOOP_CONTEXT,
    );
    return { execute, wrapped };
  }

  it("marks the circuit breaker's block, so the save_memory nudge stays quiet", async () => {
    const { execute, wrapped } = alreadyAttachedTool();
    const [definition] = toToolDefinitions([wrapped]);
    const params = { tools: ["job_list"] };

    for (let i = 0; i < GLOBAL_CIRCUIT_BREAKER_THRESHOLD; i += 1) {
      const noop = (await definition.execute(`load-${i}`, params, undefined, undefined, extensionContext)) as Result;
      // The control: the success-shaped no-op is no failure at all, so there
      // is nothing for the nudge to attach to on the way in.
      expect(readAsTheHookDoes("tools_load", noop)).toBeNull();
    }

    const blocked = (await definition.execute(
      "load-blocked",
      params,
      undefined,
      undefined,
      extensionContext,
    )) as Result;

    expect(execute).toHaveBeenCalledTimes(GLOBAL_CIRCUIT_BREAKER_THRESHOLD);
    expect(blocked.details).toMatchObject({
      status: "error",
      tool: "tools_load",
      [TOOL_REFUSAL_RESULT_FIELD]: true,
    });
    // The reason reaches the model unchanged.
    expect(String(blocked.details?.error)).toContain("global circuit breaker");
    const detected = readAsTheHookDoes("tools_load", blocked);
    expect(detected).not.toBeNull();
    expect(detected?.exploratory).toBe(true);
  });

  it("throws the block as a refusal from the wrapper itself", async () => {
    const { wrapped } = alreadyAttachedTool();
    const params = { tools: ["job_list"] };
    for (let i = 0; i < GLOBAL_CIRCUIT_BREAKER_THRESHOLD; i += 1) {
      await wrapped.execute(`load-${i}`, params, undefined, undefined);
    }

    const thrown = await wrapped.execute("load-blocked", params, undefined, undefined).then(
      () => undefined,
      (err: unknown) => err,
    );

    expect(thrown).toBeInstanceOf(Error);
    expect(isThrownPlatformRefusal(thrown)).toBe(true);
    expect(String((thrown as Error).message)).toContain("global circuit breaker");
  });

  it("marks a plugin hook's block the same way", async () => {
    hookRunner.hasHooks.mockReturnValue(true);
    hookRunner.runBeforeToolCall.mockResolvedValue({ block: true, blockReason: "no browser in this session" });
    const execute = vi.fn();
    const [definition] = toToolDefinitions([{ name: "oc_browser", execute } as unknown as AnyAgentTool]);

    const blocked = (await definition.execute("browse-1", {}, undefined, undefined, extensionContext)) as Result;

    expect(execute).not.toHaveBeenCalled();
    expect(blocked.details).toMatchObject({
      status: "error",
      error: "no browser in this session",
      [TOOL_REFUSAL_RESULT_FIELD]: true,
    });
    expect(readAsTheHookDoes("oc_browser", blocked)?.exploratory).toBe(true);
  });

  it("still reads a tool that threw as the fault it is", async () => {
    const execute = vi.fn(async () => {
      throw new Error("boom: undefined is not a function");
    });
    const [definition] = toToolDefinitions([{ name: "oc_browser", execute } as unknown as AnyAgentTool]);

    const failed = (await definition.execute("browse-2", {}, undefined, undefined, extensionContext)) as Result;

    expect(failed.details).toMatchObject({ status: "error", error: "boom: undefined is not a function" });
    expect(failed.details?.[TOOL_REFUSAL_RESULT_FIELD]).toBeUndefined();
    const detected = readAsTheHookDoes("oc_browser", failed);
    expect(detected).not.toBeNull();
    expect(detected?.exploratory).toBe(false);
  });
});
