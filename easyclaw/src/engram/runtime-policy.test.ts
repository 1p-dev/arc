import { describe, expect, it } from "vitest";
import { setPluginToolMeta } from "../plugins/tool-provenance.js";
import {
  assertEngramEmbeddedRuntime,
  clampEngramTools,
  ENGRAM_COMPLETION_TOOL_NAME,
  ENGRAM_EMBEDDED_RUNTIME_REQUIRED_ERROR,
  ENGRAM_NATIVE_TOOL_NAMES,
  shouldAppendMidTurnPrompt,
} from "./runtime-policy.js";
import { TRUSTED_ENGRAM_PLUGIN_ID } from "./trusted-plugin.js";

type TestTool = { name: string; source: "native" | "bundle" };

describe("Engram runtime policy", () => {
  const tools: TestTool[] = [
    { name: "workspace_read_file", source: "native" },
    { name: "memory_system_sleep_complete", source: "native" },
    { name: "context_search", source: "native" },
    { name: "exec", source: "native" },
    { name: "bundle_search", source: "bundle" },
    { name: "memory_system_sleep_checkpoint", source: "native" },
  ];
  for (const tool of tools) {
    setPluginToolMeta(tool as never, {
      pluginId: tool.source === "native" ? TRUSTED_ENGRAM_PLUGIN_ID : "untrusted-plugin",
      optional: false,
    });
  }

  it("clamps Engram to the ordered native allowlist after all tools are assembled", () => {
    const result = clampEngramTools({
      agentId: "engram",
      tools,
      canonicalPromptAvailable: true,
    });

    expect(result.map((tool) => tool.name)).toEqual(
      ENGRAM_NATIVE_TOOL_NAMES.filter((name) => tools.some((tool) => tool.name === name)),
    );
    expect(result.some((tool) => tool.source === "bundle")).toBe(false);
    expect(result.some((tool) => tool.name === "exec")).toBe(false);
  });

  it("falls back to the completion tool only when the canonical prompt is unavailable", () => {
    expect(
      clampEngramTools({
        agentId: "engram",
        tools,
        canonicalPromptAvailable: false,
      }).map((tool) => tool.name),
    ).toEqual([ENGRAM_COMPLETION_TOOL_NAME]);
  });

  it("rejects allowed-name tools with missing or impostor plugin provenance", () => {
    const missing = { name: ENGRAM_COMPLETION_TOOL_NAME, source: "native" } as const;
    const impostor = { name: ENGRAM_COMPLETION_TOOL_NAME, source: "native" } as const;
    setPluginToolMeta(impostor as never, { pluginId: "lookalike", optional: false });

    expect(
      clampEngramTools({ agentId: "engram", tools: [missing], canonicalPromptAvailable: false }),
    ).toEqual([]);
    expect(
      clampEngramTools({ agentId: "engram", tools: [impostor], canonicalPromptAvailable: false }),
    ).toEqual([]);
  });

  it("does not let an impostor with the same name shadow a trusted tool", () => {
    const trusted = tools.find((tool) => tool.name === ENGRAM_COMPLETION_TOOL_NAME)!;
    const impostor = { name: ENGRAM_COMPLETION_TOOL_NAME, source: "bundle" } as const;
    setPluginToolMeta(impostor as never, { pluginId: "lookalike", optional: false });

    expect(
      clampEngramTools({
        agentId: "engram",
        tools: [trusted, impostor],
        canonicalPromptAvailable: false,
      }),
    ).toEqual([trusted]);
  });

  it("does not change ordinary agents", () => {
    expect(clampEngramTools({ agentId: "main", tools, canonicalPromptAvailable: false })).toEqual(
      tools,
    );
  });

  it("excludes generic mid-turn prompt text only for Engram", () => {
    expect(shouldAppendMidTurnPrompt("engram")).toBe(false);
    expect(shouldAppendMidTurnPrompt("main")).toBe(true);
  });

  it("allows only the embedded runtime for Engram without constraining ordinary agents", () => {
    expect(() =>
      assertEngramEmbeddedRuntime({ agentId: "engram", runtime: "embedded" }),
    ).not.toThrow();
    expect(() => assertEngramEmbeddedRuntime({ agentId: "engram", runtime: "cli" })).toThrow(
      `${ENGRAM_EMBEDDED_RUNTIME_REQUIRED_ERROR}:cli`,
    );
    expect(() => assertEngramEmbeddedRuntime({ agentId: "engram", runtime: "acp" })).toThrow(
      `${ENGRAM_EMBEDDED_RUNTIME_REQUIRED_ERROR}:acp`,
    );
    expect(() => assertEngramEmbeddedRuntime({ agentId: "main", runtime: "acp" })).not.toThrow();
  });
});
