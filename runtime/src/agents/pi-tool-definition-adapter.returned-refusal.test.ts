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
import { detectToolFailure } from "./memory/turn-failures.js";
import { toToolDefinitions } from "./pi-tool-definition-adapter.js";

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

/** What the Vault answers for an item whose kind may be used but never read back. */
const KIND_USE_ONLY = {
  status: "error",
  error: "kind_use_only",
  message: "This item's kind may be used in a binding but never read back.",
};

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
    const handBuilt = { content: [{ type: "text", text: JSON.stringify(KIND_USE_ONLY, null, 2) }] };
    const result = await runTool(toolReturning("oc_vault", handBuilt));

    expect(detectToolFailure({ toolName: "oc_vault", result: result.content, details: result.details })).toEqual({
      summary: expect.any(String),
      exploratory: true,
    });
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
