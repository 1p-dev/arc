/**
 * A refusal a tool RETURNS is a refusal, exactly as one it throws -- and it
 * never reaches the turn-failure store.
 *
 * Three attempts have now been made at this. Each taught the detector one more
 * OUTPUT SHAPE after a live probe found the previous one wanting, each went
 * green, and each still misfired in production:
 *
 *   d1bd0f67a  marked what `tools_load` returns  -> int-8 FAIL 2/3
 *   39367d8d3  read the refusal before `isError` -> 0.3.210 shakedown re-read 3
 *   db1f144b6  read the Vault's `ok:false` shape -> 0.3.210 shakedown re-read 3
 *
 * The reason every one of them passed is in this file's own history: the
 * fixtures were WRITTEN, not built. batch-8 asserted `{status:"error",
 * error:"kind_use_only", message}`, a shape `oc-vault-tool.results.ts` does not
 * produce; batch-9 fixed that one and left `OWNER_ONLY` restated by hand beside
 * it, and both only ever exercised ONE of the two hook call shapes -- the
 * banner's. The store the harm actually lives in is written from the other.
 *
 * So nothing here is written by hand. Every input is built by running the REAL
 * tool through the REAL boundary, and every verdict is read at BOTH call sites
 * that ask for one:
 *
 *   `sessions/assistant-images-hooks.ts:271`  the inline banner
 *   `sessions/llm-capture-hooks.ts:87`        the per-session failure store,
 *                                             which feeds the
 *                                             success-after-failure hint and
 *                                             `buildFailuresWarning`
 */
import { describe, expect, it, vi } from "vitest";
import {
  buildFailuresWarning,
  clearFailures,
  consumeSuccessHint,
  detectToolFailure,
  getRecentFailures,
  hasUnresolvedFailures,
  recordToolFailure,
} from "./memory/turn-failures.js";
import { toToolDefinitions } from "./pi-tool-definition-adapter.js";
import { isToolResultError } from "./pi-tool-result-error.js";
import { errorResult } from "./tools/oc-vault-tool.results.js";
import { createToolsLoadTool } from "./tools/policy/tools-load.js";
import { recordPluginTool } from "./tools/registry/catalog.js";

/**
 * The per-agent tool policy is the only thing `tools_load` reads off disk, and
 * on a box with no `openclaw.json` it fails closed -- which would answer
 * `unavailable_for_agent` to every case here, including the owner-only one.
 * Only the READER is replaced; every refusal envelope below is still built by
 * the shipped tool.
 */
const policy = vi.hoisted(() => ({ allowlist: null as ReadonlySet<string> | null }));

vi.mock("./tools/policy/allowlist.js", () => ({
  readAgentToolAllowlist: async () => policy.allowlist,
  readAgentToolAllowlistSync: () => policy.allowlist,
  readAgentToolPolicySync: () => null,
  readAgentToolAllowlistDetailed: async () => ({ allowlist: policy.allowlist }),
}));

type AnyTool = Parameters<typeof toToolDefinitions>[0][number];
type ToolResult = Awaited<ReturnType<ReturnType<typeof toToolDefinitions>[number]["execute"]>>;

async function runThroughBoundary(tool: AnyTool, params: Record<string, unknown> = {}): Promise<ToolResult> {
  const [definition] = toToolDefinitions([tool]);
  if (!definition) {
    throw new Error("missing tool definition");
  }
  return await definition.execute("call-1", params, undefined, undefined, {} as never);
}

function toolReturning(name: string, result: unknown): AnyTool {
  return {
    name,
    description: name,
    parameters: { type: "object", properties: {} },
    execute: async () => result,
  } as unknown as AnyTool;
}

/** The shipped `tools_load`, run for real, with only its policy reader mocked. */
async function runToolsLoad(
  params: Record<string, unknown>,
  options: { senderIsOwner?: boolean; allowlist?: ReadonlySet<string> | null } = {},
): Promise<ToolResult> {
  policy.allowlist = options.allowlist ?? null;
  const tool = createToolsLoadTool(
    "agent:main:refusal-classification",
    "main",
    options.senderIsOwner ?? true,
    undefined,
  ) as unknown as AnyTool;
  return await runThroughBoundary(tool, params);
}

/** Every text block a result carries, in order. */
function resultTexts(result: ToolResult): string[] {
  const content = (result as { content?: unknown }).content;
  return Array.isArray(content)
    ? content.flatMap((block) =>
        block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string"
          ? [(block as { text: string }).text]
          : [],
      )
    : [];
}

/**
 * What `sessions/assistant-images-hooks.ts:271` asks -- the message's own
 * content array, its `details`, and the `isError` flag the tool-result boundary
 * derives from `isToolResultError`. This is the call that decides the banner.
 */
function bannerInput(toolName: string, result: ToolResult) {
  return {
    toolName,
    isError: isToolResultError(result),
    error: undefined,
    result: (result as { content?: unknown }).content,
    details: (result as { details?: unknown }).details,
  };
}

/**
 * What `sessions/llm-capture-hooks.ts:87` asks -- and it is a DIFFERENT shape:
 * `event.result` is the whole tool result, envelope and all, not the content
 * array, and `PluginHookAfterToolCallEvent` carries no `isError` at all. What it
 * does carry is `error`, filled from `extractToolErrorMessage(result)` whenever
 * the result is an error. That string is recomputed from the result here rather
 * than imported, because `extractToolErrorMessage` lives in
 * `pi-embedded-subscribe.tools.ts`, which drags the channel-plugin graph into
 * what should be a unit test.
 *
 * This is the call that writes the failure store, and no previous test used it.
 */
function failureStoreInput(toolName: string, result: ToolResult) {
  const failed = isToolResultError(result);
  const details = (result as { details?: { message?: unknown; error?: unknown } }).details;
  const message = typeof details?.message === "string" ? details.message : undefined;
  const error = typeof details?.error === "string" ? details.error : undefined;
  return {
    toolName,
    isError: undefined,
    error: failed ? (message ?? error ?? resultTexts(result)[0]) : undefined,
    result,
    details,
  };
}

/** Exactly what the `after_tool_call` hook does with the verdict. */
function recordThroughHook(sessionKey: string, toolName: string, result: ToolResult) {
  const failure = detectToolFailure(failureStoreInput(toolName, result));
  if (failure && !failure.exploratory) {
    recordToolFailure(sessionKey, toolName, failure.summary);
  }
  return failure;
}

function expectRefusal(toolName: string, result: ToolResult) {
  expect((result as { details?: Record<string, unknown> }).details?.refusal).toBe(true);
  expect(detectToolFailure(bannerInput(toolName, result))).toEqual({
    summary: expect.any(String),
    exploratory: true,
  });
  expect(detectToolFailure(failureStoreInput(toolName, result))).toEqual({
    summary: expect.any(String),
    exploratory: true,
  });
}

describe("a coded refusal the platform returns is marked at the boundary", () => {
  it("marks tools_load's owner-only verdict, read the same way by both hooks", async () => {
    recordPluginTool({ name: "cron", description: "Scheduled jobs.", ownerOnly: true });
    const result = await runToolsLoad({ tools: ["cron"] }, { senderIsOwner: false });

    expect((result as { details?: { error?: unknown } }).details?.error).toBe("owner_only");
    expectRefusal("tools_load", result);
  });

  it("marks tools_load's policy verdict, the one the 0.3.210 shakedown watched twice", async () => {
    recordPluginTool({ name: "probe_policy_denied", description: "A tool this agent's policy omits." });
    const result = await runToolsLoad({ tools: ["probe_policy_denied"] }, { allowlist: new Set(["tools_load"]) });

    expect((result as { details?: { error?: unknown } }).details?.error).toBe("unavailable_for_agent");
    expectRefusal("tools_load", result);
  });

  it("marks the Vault's kind refusal, built by the Vault's own result builder", async () => {
    // `oc-vault-tool.results.ts` writes `content: [{type:"text", text: JSON}]`
    // and `isError: true` BY HAND -- no `details` at all -- so the boundary has
    // nothing to stamp unless it reads the block the tool wrote. This is the
    // envelope the mai int-8 probe read off the wire.
    const result = await runThroughBoundary(
      toolReturning("oc_vault", errorResult("access_denied", { reason: "kind_use_only" })),
    );

    expect(JSON.parse(String(resultTexts(result)[0]))).toEqual({
      ok: false,
      error: "access_denied",
      reason: "kind_use_only",
    });
    expectRefusal("oc_vault", result);
  });

  it("reads the refusal past an annotation block the loader appends after it", async () => {
    // A partial load answers with the envelope AND a "could not attach" note as
    // a second block, so the joined text is no longer a JSON document. The
    // reading is per block for exactly that reason.
    const result = await runThroughBoundary(
      toolReturning("tools_load", {
        content: [
          {
            type: "text",
            text: JSON.stringify({ status: "error", error: "owner_only", message: "Owner-only." }, null, 2),
          },
          { type: "text", text: "NOTE: cron could not attach to the current run." },
        ],
        isError: true,
      }),
    );

    expectRefusal("tools_load", result);
  });
});

describe("a marked refusal never enters the turn-failure store", () => {
  const sessionKey = "agent:test:refusal-classification";

  it("records nothing, warns about nothing, and never arms the success hint", async () => {
    clearFailures(sessionKey);
    const refused = await runThroughBoundary(
      toolReturning("oc_vault", errorResult("access_denied", { reason: "kind_use_only" })),
    );

    expect(recordThroughHook(sessionKey, "oc_vault", refused)?.exploratory).toBe(true);

    // The three consumers the brief names, all fed from the same store.
    expect(getRecentFailures(sessionKey)).toEqual([]);
    expect(hasUnresolvedFailures(sessionKey)).toBe(false);
    expect(buildFailuresWarning(sessionKey)).toBe("");

    const succeeded = await runThroughBoundary(toolReturning("oc_vault", { ok: true, item: "ref" }));
    expect(detectToolFailure(failureStoreInput("oc_vault", succeeded))).toBeNull();
    expect(consumeSuccessHint(sessionKey)).toBe(false);
    clearFailures(sessionKey);
  });

  it("still records a genuine fault, at both call shapes", async () => {
    clearFailures(sessionKey);
    const result = await runThroughBoundary(
      toolReturning("oc_browser", { status: "error", error: "spawn_failed", message: "could not start the worker" }),
    );

    expect((result as { details?: Record<string, unknown> }).details?.refusal).toBeUndefined();
    expect(detectToolFailure(bannerInput("oc_browser", result))?.exploratory).toBe(false);
    expect(recordThroughHook(sessionKey, "oc_browser", result)?.exploratory).toBe(false);
    expect(getRecentFailures(sessionKey)).toHaveLength(1);
    expect(hasUnresolvedFailures(sessionKey)).toBe(true);
    clearFailures(sessionKey);
  });

  it("leaves a successful result untouched", async () => {
    const ok = await runThroughBoundary(toolReturning("tools_load", { status: "ok", loaded: ["cron"] }));
    expect((ok as { details?: unknown }).details).toEqual({ status: "ok", loaded: ["cron"] });
    expect(detectToolFailure(bannerInput("tools_load", ok))).toBeNull();
    expect(detectToolFailure(failureStoreInput("tools_load", ok))).toBeNull();
  });
});
