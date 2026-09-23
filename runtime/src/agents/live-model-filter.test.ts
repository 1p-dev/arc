import { describe, expect, it, vi } from "vitest";

const runtimeMocks = vi.hoisted(() => ({ resolveProviderModernModelRef: vi.fn() }));

vi.mock("../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/provider-runtime.js")>()),
  resolveProviderModernModelRef: runtimeMocks.resolveProviderModernModelRef,
}));

const { isModernModelRef } = await import("./live-model-filter.js");

/**
 * This filter decides which models the live suites probe, and a false answer
 * means SKIP. It used to answer false whenever no provider plugin spoke, and
 * only ten of the thirty-eight bundled providers implement the hook, so a live
 * run silently covered ten providers and still reported green.
 *
 * The curated catalogue now answers when no plugin does.
 */
describe("isModernModelRef", () => {
  it("lets a provider plugin answer for itself, in both directions", () => {
    runtimeMocks.resolveProviderModernModelRef.mockReturnValue(true);
    expect(isModernModelRef({ provider: "zai", id: "anything-at-all" })).toBe(true);

    // A plugin saying no must still mean no, even for a curated model:
    // the provider knows its own catalogue better than the fallback does.
    runtimeMocks.resolveProviderModernModelRef.mockReturnValue(false);
    expect(isModernModelRef({ provider: "openai", id: "gpt-6-sol" })).toBe(false);
  });

  it("falls back to the curated catalogue when no plugin answers", () => {
    runtimeMocks.resolveProviderModernModelRef.mockReturnValue(undefined);
    // openai has no bundled hook: its capability marking lives in the
    // agency-agent plugin, which is absent here and in any plugin-less run.
    expect(isModernModelRef({ provider: "openai", id: "gpt-6-sol" })).toBe(true);
  });

  it("still skips a model neither the plugins nor the catalogue know", () => {
    runtimeMocks.resolveProviderModernModelRef.mockReturnValue(undefined);
    expect(isModernModelRef({ provider: "openai", id: "gpt-3.5-turbo-0301" })).toBe(false);
  });

  it("skips a ref that names no provider or no model", () => {
    runtimeMocks.resolveProviderModernModelRef.mockReturnValue(undefined);
    expect(isModernModelRef({ provider: "", id: "gpt-6-sol" })).toBe(false);
    expect(isModernModelRef({ provider: "openai", id: "  " })).toBe(false);
    expect(isModernModelRef({ provider: null, id: null })).toBe(false);
  });
});
