/**
 * A refusal a tool RETURNS is a refusal, exactly as one it throws.
 *
 * The throw path has been marked since 0.3.208: `buildToolExecutionErrorResult`
 * stamps `refusal: true` on the envelope, because the `gatewayCode` the
 * classifier reads does not survive the flattening to a sentence, and the
 * save_memory nudge reads the envelope rather than the thrown error.
 *
 * `tools_load` never throws. It answers `{status:"error", error:"owner_only",
 * message: ...}` and returns, so nothing stamped it, and the int-7 probe of mai
 * watched the nudge -- "distil the failure ... call save_memory" -- render on
 * all three of its `owner_only` refusals, with the success-after-failure hint
 * firing behind them (`.local/next-stage/mai-probe-int7.md`, abnormality 2).
 *
 * These pin the return path getting the same mark, from the same vocabulary.
 */
import { describe, expect, it } from "vitest";
import { clearFailures, consumeSuccessHint, detectToolFailure, recordToolFailure } from "./memory/turn-failures.js";
import { toToolDefinitions } from "./pi-tool-definition-adapter.js";
import { errorResult } from "./tools/oc-vault-tool.results.js";

type AnyTool = Parameters<typeof toToolDefinitions>[0][number];

function toolReturning(name: string, result: unknown): AnyTool {
  return {
    name,
    description: name,
    parameters: { type: "object", properties: {} },
    execute: async () => result,
  } as unknown as AnyTool;
}

async function runTool(tool: AnyTool) {
  const [definition] = toToolDefinitions([tool]);
  if (!definition) {
    throw new Error("missing tool definition");
  }
  return await definition.execute("call-1", {}, undefined, undefined, {} as Parameters<typeof definition.execute>[4]);
}

/** What `tools_load` returns when the run holds no owner authority. */
const OWNER_ONLY = {
  status: "error",
  error: "owner_only",
  message:
    "Owner-only, cannot load in this session: oc_cron. Owner authority was not present when this webchat run " +
    "registered its tools. Do NOT retry.",
};

/**
 * What the Vault ACTUALLY answers for an item whose kind may be used but never
 * read back -- built by the tool's own result builder, not restated, so this
 * fixture cannot drift from the shipped shape again.
 *
 * It is `{"ok":false,"error":"access_denied","reason":"kind_use_only"}` with
 * `isError: true`, no `status` key and no `details` at all. The batch-8 fixture
 * said `{status:"error", error:"kind_use_only", message}`, a shape
 * `oc-vault-tool.results.ts` does not produce, so it passed against a reader
 * that could not classify the live envelope and the save_memory nudge went on
 * rendering on the Vault's refusal (`.local/next-stage/mai-probe-int8.md`,
 * FAIL 3).
 */
const VAULT_KIND_USE_ONLY = errorResult("access_denied", { reason: "kind_use_only" });

describe("a returned coded refusal is marked on the envelope", () => {
  it("marks tools_load's owner-only verdict, and the nudge then stays quiet", async () => {
    const result = await runTool(toolReturning("tools_load", OWNER_ONLY));

    expect((result.details as Record<string, unknown>).refusal).toBe(true);
    expect(detectToolFailure({ toolName: "tools_load", result: result.content, details: result.details })).toEqual({
      summary: expect.any(String),
      exploratory: true,
    });
  });

  it("marks the Vault's kind refusal on a hand-built result with no envelope of its own", async () => {
    // `oc-vault-tool.results.ts` builds `{content:[{type:"text", text: JSON}]}`
    // by hand, so the only copy of the code that reaches a reader is the
    // serialised JSON in the text block. The detector reads that too.
    const result = await runTool(toolReturning("oc_vault", VAULT_KIND_USE_ONLY));

    // The shape the probe read off the wire, asserted rather than assumed.
    expect(JSON.parse(String((result.content as Array<{ text?: unknown }>)[0]?.text))).toEqual({
      ok: false,
      error: "access_denied",
      reason: "kind_use_only",
    });
    // The hook's own call shape: `isError` is true, because the boundary derives
    // it from `isToolResultError` and `ok:false` says error.
    expect(
      detectToolFailure({ toolName: "oc_vault", isError: true, result: result.content, details: result.details }),
    ).toEqual({
      summary: expect.any(String),
      exploratory: true,
    });
  });

  it("keeps the success-after-failure hint from firing behind the Vault's refusal", async () => {
    // FAIL 4: the next successful call in the probe's chat carried "This tool
    // call succeeded AFTER a previous failure in this session", because the
    // refusal had been recorded as a failure. An exploratory verdict is never
    // recorded, so nothing arms the hint.
    const sessionKey = "agent:test:vault-kind-use-only";
    clearFailures(sessionKey);
    const refused = await runTool(toolReturning("oc_vault", VAULT_KIND_USE_ONLY));

    // Exactly what `llm-capture-hooks.ts` does with the verdict.
    const failure = detectToolFailure({
      toolName: "oc_vault",
      isError: true,
      result: refused.content,
      details: refused.details,
    });
    if (failure && !failure.exploratory) {
      recordToolFailure(sessionKey, "oc_vault", failure.summary);
    }

    const succeeded = await runTool(toolReturning("oc_vault", { ok: true, item: "ref" }));
    expect(
      detectToolFailure({ toolName: "oc_vault", result: succeeded.content, details: succeeded.details }),
    ).toBeNull();
    expect(consumeSuccessHint(sessionKey)).toBe(false);
    clearFailures(sessionKey);
  });

  it("reads the refusal past an annotation block the loader appends after it", async () => {
    // A partial load answers with the envelope AND a "could not attach" note as
    // a second block, so the joined text is no longer a JSON document. The
    // reading is per block for exactly that reason.
    const annotated = {
      content: [
        { type: "text", text: JSON.stringify(OWNER_ONLY, null, 2) },
        { type: "text", text: "NOTE: oc_cron could not attach to the current run; it will be available next turn." },
      ],
    };

    expect(detectToolFailure({ toolName: "tools_load", result: annotated.content })?.exploratory).toBe(true);
  });

  it("leaves a returned fault alone", async () => {
    const result = await runTool(
      toolReturning("oc_browser", { status: "error", error: "spawn_failed", message: "could not start the worker" }),
    );

    expect((result.details as Record<string, unknown>).refusal).toBeUndefined();
    expect(detectToolFailure({ toolName: "oc_browser", result: result.content, details: result.details })).toEqual({
      summary: expect.any(String),
      exploratory: false,
    });
  });

  it("leaves a successful result untouched", async () => {
    const result = await runTool(toolReturning("tools_load", { status: "ok", loaded: ["oc_cron"] }));

    expect(result.details).toEqual({ status: "ok", loaded: ["oc_cron"] });
    expect(detectToolFailure({ toolName: "tools_load", result: result.content, details: result.details })).toBeNull();
  });
});
