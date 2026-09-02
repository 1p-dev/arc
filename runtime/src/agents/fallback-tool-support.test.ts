import { describe, expect, it, vi } from "vitest";
import {
  fallbackDropsToolSupport,
  fallbackToolSupportErrorMessage,
} from "./fallback-tool-support.js";
import type { ModelFallbackTransition } from "./model-fallback.js";

const TRANSITION: ModelFallbackTransition = {
  fromProvider: "anthropic",
  fromModel: "claude-opus-4-5",
  toProvider: "venice",
  toModel: "venice-uncensored",
  reason: "rate_limit",
  attempt: 1,
};

const TOOL_LESS = { compat: { supportsTools: false } };
const TOOL_CAPABLE = { compat: { supportsTools: true } };
/** No compat bag at all: `supportsTools` is opt-out, so this model carries tools. */
const UNDECLARED = {};

function previous(model: { compat?: unknown } | undefined) {
  return vi.fn(async () => model);
}

describe("fallbackDropsToolSupport", () => {
  it("blocks a fallback onto a model that cannot carry tools", async () => {
    await expect(
      fallbackDropsToolSupport({
        fallbackTransition: TRANSITION,
        disableTools: undefined,
        candidateModel: TOOL_LESS,
        resolvePreviousModel: previous(TOOL_CAPABLE),
      }),
    ).resolves.toBe(true);
  });

  it("blocks when the predecessor only declared tools by omission", async () => {
    await expect(
      fallbackDropsToolSupport({
        fallbackTransition: TRANSITION,
        disableTools: undefined,
        candidateModel: TOOL_LESS,
        resolvePreviousModel: previous(UNDECLARED),
      }),
    ).resolves.toBe(true);
  });

  it("blocks when the predecessor cannot be resolved at all", async () => {
    await expect(
      fallbackDropsToolSupport({
        fallbackTransition: TRANSITION,
        disableTools: undefined,
        candidateModel: TOOL_LESS,
        resolvePreviousModel: previous(undefined),
      }),
    ).resolves.toBe(true);
  });

  it("allows a fallback onto a tool-capable model", async () => {
    const resolvePreviousModel = previous(TOOL_CAPABLE);
    await expect(
      fallbackDropsToolSupport({
        fallbackTransition: TRANSITION,
        disableTools: undefined,
        candidateModel: TOOL_CAPABLE,
        resolvePreviousModel,
      }),
    ).resolves.toBe(false);
    // The predecessor lookup is the expensive half; it must stay lazy.
    expect(resolvePreviousModel).not.toHaveBeenCalled();
  });

  it("allows a tool-less chain to keep working: nothing to preserve", async () => {
    await expect(
      fallbackDropsToolSupport({
        fallbackTransition: TRANSITION,
        disableTools: undefined,
        candidateModel: TOOL_LESS,
        resolvePreviousModel: previous(TOOL_LESS),
      }),
    ).resolves.toBe(false);
  });

  it("ignores a run that asked for no tools in the first place", async () => {
    await expect(
      fallbackDropsToolSupport({
        fallbackTransition: TRANSITION,
        disableTools: true,
        candidateModel: TOOL_LESS,
        resolvePreviousModel: previous(TOOL_CAPABLE),
      }),
    ).resolves.toBe(false);
  });

  it("leaves a directly selected tool-less model alone (no transition)", async () => {
    await expect(
      fallbackDropsToolSupport({
        fallbackTransition: undefined,
        disableTools: undefined,
        candidateModel: TOOL_LESS,
        resolvePreviousModel: previous(TOOL_CAPABLE),
      }),
    ).resolves.toBe(false);
  });
});

describe("fallbackToolSupportErrorMessage", () => {
  it("names both models so the chain reason is readable in the attempt list", () => {
    const message = fallbackToolSupportErrorMessage(TRANSITION);
    expect(message).toContain("venice/venice-uncensored");
    expect(message).toContain("anthropic/claude-opus-4-5");
    expect(message).toContain("cannot use tools");
  });
});
