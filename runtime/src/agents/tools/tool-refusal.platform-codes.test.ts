/**
 * The guard: every coded refusal the platform can emit is recognised, and no
 * code the refusal producers write is left unclassified.
 *
 * This defect came back three times (`d1bd0f67a`, then `39367d8d3` and
 * `db1f144b6`) because each fix was written against the ONE shape the latest
 * live probe had caught, and nothing stopped the next refusal -- a new code, or
 * an old code down a call site nobody had read -- from quietly becoming a turn
 * failure again. A refusal recorded as a failure tells the model it has an
 * unresolved fault after the platform has correctly said no, which invites it to
 * retry or work around its own guardrails.
 *
 * Two guards, both derived from the source rather than typed out here:
 *
 *   A. every member of `PLATFORM_REFUSAL_CODES` survives the whole real path --
 *      built by a shipped result builder, stamped by the shipped tool boundary,
 *      read as a refusal at BOTH hook call shapes. Add a code to the set and it
 *      is covered from that moment.
 *   B. every code the refusal producers can actually emit is either a refusal or
 *      a fault. Add `err("something_new", ...)` to `tools_load` and this fails
 *      until somebody decides which it is.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { detectToolFailure } from "../memory/turn-failures.js";
import { toToolDefinitions } from "../pi-tool-definition-adapter.js";
import { isToolResultError } from "../pi-tool-result-error.js";
import { errorResult } from "./oc-vault-tool.results.js";
import { toolsLoadErrorResult } from "./policy/tools-load.js";
import { isPlatformFaultCode, isPlatformRefusalCode, PLATFORM_REFUSAL_CODES } from "./tool-refusal.js";

type AnyTool = Parameters<typeof toToolDefinitions>[0][number];
type ToolResult = Awaited<ReturnType<ReturnType<typeof toToolDefinitions>[number]["execute"]>>;

async function throughBoundary(name: string, result: unknown): Promise<ToolResult> {
  const [definition] = toToolDefinitions([
    {
      name,
      description: name,
      parameters: { type: "object", properties: {} },
      execute: async () => result,
    } as unknown as AnyTool,
  ]);
  if (!definition) {
    throw new Error("missing tool definition");
  }
  return await definition.execute("call-1", {}, undefined, undefined, {} as never);
}

/** `sessions/assistant-images-hooks.ts:271` -- the banner. */
function bannerInput(toolName: string, result: ToolResult) {
  return {
    toolName,
    isError: isToolResultError(result),
    result: (result as { content?: unknown }).content,
    details: (result as { details?: unknown }).details,
  };
}

/**
 * `sessions/llm-capture-hooks.ts:87` -- the failure store, and a different
 * shape: the whole result, no `isError`, and an `error` string the hook fills
 * from `extractToolErrorMessage`. See the note in
 * `pi-tool-definition-adapter.returned-refusal.test.ts`.
 */
function failureStoreInput(toolName: string, result: ToolResult) {
  const details = (result as { details?: { message?: unknown; error?: unknown } }).details;
  return {
    toolName,
    error: isToolResultError(result)
      ? typeof details?.message === "string"
        ? details.message
        : typeof details?.error === "string"
          ? details.error
          : "vault refused"
      : undefined,
    result,
    details,
  };
}

/**
 * The three envelopes a coded refusal actually reaches a reader in, each built
 * by the shipped builder that writes it:
 *
 *   `{status:"error", error:<code>, message}`   `tools_load`
 *   `{ok:false, error:<code>}`                  the Vault, code in `error`
 *   `{ok:false, error:"access_denied",
 *     reason:<code>}`                           the Vault, code in `reason` --
 *                                               the live `kind_use_only` shape
 *
 * The Vault builder's parameter is a union of the three codes it happens to
 * write today; the cast puts an arbitrary code in the same slot without
 * restating the shape, which is the part that kept drifting.
 */
type VaultCode = Parameters<typeof errorResult>[0];

function envelopesFor(code: string): Array<{ tool: string; result: unknown }> {
  return [
    { tool: "tools_load", result: toolsLoadErrorResult(code, `refused: ${code}.`) },
    { tool: "oc_vault", result: errorResult(code as VaultCode) },
    { tool: "oc_vault", result: errorResult("access_denied", { reason: code }) },
  ];
}

describe("guard A: every platform refusal code survives the real path", () => {
  for (const code of PLATFORM_REFUSAL_CODES) {
    it(`${code} is stamped at the boundary and refused at both hooks`, async () => {
      for (const { tool, result } of envelopesFor(code)) {
        const built = await throughBoundary(tool, result);
        const shape = JSON.stringify(result);

        expect((built as { details?: Record<string, unknown> }).details?.refusal, shape).toBe(true);
        expect(detectToolFailure(bannerInput(tool, built))?.exploratory, shape).toBe(true);
        expect(detectToolFailure(failureStoreInput(tool, built))?.exploratory, shape).toBe(true);
      }
    });
  }
});

/**
 * Read a producer's own source and return the codes it passes to its result
 * builder. Deriving them beats listing them: a list here would go stale the
 * first time somebody adds a refusal, which is the failure mode this guard
 * exists to stop.
 */
function codesPassedTo(builder: string, relativePath: string): string[] {
  const source = readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), "utf8");
  const found = new Set<string>();
  for (const match of source.matchAll(new RegExp(String.raw`\b${builder}\(\s*"([a-z_]+)"`, "g"))) {
    const code = match[1];
    if (code) {
      found.add(code);
    }
  }
  return [...found].toSorted();
}

describe("guard B: no code a refusal producer emits is left unclassified", () => {
  it("classifies every code tools_load returns", () => {
    const codes = codesPassedTo("err", "./policy/tools-load.ts");
    expect(codes.length).toBeGreaterThan(5);
    for (const code of codes) {
      expect(isPlatformRefusalCode(code) || isPlatformFaultCode(code), `${code} is neither refusal nor fault`).toBe(
        true,
      );
    }
  });

  it("classifies every code the Vault's result builder accepts", () => {
    // The builder's own parameter union, not its call sites: it is the complete
    // list by construction, and it survives a code written through a ternary.
    const source = readFileSync(fileURLToPath(new URL("./oc-vault-tool.results.ts", import.meta.url)), "utf8");
    const signature = source.match(/export function errorResult\(\s*error:([^,]+),/)?.[1] ?? "";
    const codes = [...signature.matchAll(/"([a-z_]+)"/g)].map((match) => match[1] ?? "");

    expect(codes).toContain("access_denied");
    for (const code of codes) {
      expect(isPlatformRefusalCode(code) || isPlatformFaultCode(code), `${code} is neither refusal nor fault`).toBe(
        true,
      );
    }
  });

  it("classifies the reason codes the Vault service records for a denial", () => {
    // `kind_use_only` reaches the agent in `reason`, not `error`, which is the
    // half `db1f144b6` could not read. The service is where those are written.
    const source = readFileSync(fileURLToPath(new URL("../../vault/service.ts", import.meta.url)), "utf8");
    const reasons = [...source.matchAll(/#deny\([^)]*"([a-z_]+)"\s*\)/g)].map((match) => match[1] ?? "");

    expect(reasons).toContain("kind_use_only");
    expect(isPlatformRefusalCode("kind_use_only")).toBe(true);
  });
});
