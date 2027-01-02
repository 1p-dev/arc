import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { detectToolFailure } from "../memory/turn-failures.js";
import { toToolDefinitions } from "../pi-tool-definition-adapter.js";
import { isToolResultError } from "../pi-tool-result-error.js";
import { createHostSiteTool } from "./host-site.js";
import { isPlatformFaultCode, isPlatformRefusalCode } from "./tool-refusal.js";
import { findRefusalProducers } from "./tool-refusal.producers.js";

const SRC_ROOT = fileURLToPath(new URL("../../", import.meta.url));

describe("hosting tool refusals use the standard refusal envelope", () => {
  it("is discovered by the refusal producer census and every code is classified", () => {
    const producer = findRefusalProducers(SRC_ROOT).find((p) => p.file === "agents/tools/host-site.ts");
    expect(producer).toBeDefined();
    expect(producer?.codes).toContain("operator_owned");
    expect(producer?.codes).toContain("missing_params");
    expect(producer?.codes).toContain("unknown_action");
    for (const code of producer?.codes ?? []) {
      expect(isPlatformRefusalCode(code) || isPlatformFaultCode(code), code).toBe(true);
    }
    expect(isPlatformFaultCode("stop_failed")).toBe(true);
    expect(isPlatformFaultCode("error")).toBe(true);
  });

  it("reads hosting refusals as refusals rather than faults at the tool boundary", async () => {
    const tool = createHostSiteTool({ agentId: "main" });
    const [definition] = toToolDefinitions([tool as unknown as Parameters<typeof toToolDefinitions>[0][number]]);
    expect(definition).toBeDefined();

    for (const params of [{ action: "mount" }, { action: "bogus_action" }]) {
      const result = await definition.execute("call-1", params, undefined, undefined, {} as never);
      const text = Array.isArray(result.content) && result.content[0]?.type === "text" ? result.content[0].text : "";
      const parsed = JSON.parse(text) as { ok?: boolean; error?: string };
      expect(parsed.ok).toBe(false);
      expect((result as { details?: Record<string, unknown> }).details?.refusal).toBe(true);

      const failure = detectToolFailure({
        toolName: "hosting",
        isError: isToolResultError(result),
        result: result.content,
        details: (result as { details?: unknown }).details,
      });
      expect(failure?.exploratory).toBe(true);
    }
  });
});
