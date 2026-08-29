import { describe, expect, it } from "vitest";
import {
  REMOVED_MODEL_PATTERNS,
  isRemovedModel,
} from "../../plugin/src/removed-models.js";

/**
 * The withdrawn-model list ("remove list") had no test of its own: it was
 * exercised only through `model-routing-check.test.ts`, which pins the SCANNER
 * and passes over the patterns as data. The patterns carry rules of their own,
 * written in the module header as instructions to whoever adds the next one,
 * and those rules are what these cases hold:
 *
 *  - a withdrawn model is DROPPED, never replaced -- the scanner's job, pinned
 *    there; here we pin only which refs are withdrawn;
 *  - patterns are anchored at the end, so a pattern for a base id does not also
 *    take an unrelated suffixed variant;
 *  - a provider-qualified pattern must not take the same id on another
 *    provider (the Ollama Cloud ids are still valid on a local Ollama server);
 *  - an unqualified pattern matches both the full `<provider>/<id>` ref and the
 *    bare id.
 *
 * Withdrawal is distinct from curated-list staleness: `gpt-5.3-codex-spark` is
 * merely superseded and must be repointed, not dropped, so it is here as a
 * negative.
 */

describe("isRemovedModel", () => {
  it.each([
    "openai-codex/gpt-5.3-codex",
    "gpt-5.3-codex",
    "gpt-5-3-codex",
    "openai-codex/gpt-5.4-codex",
    "openai-codex/gpt-5.5-codex",
    "google/gemini-3.1-flash-image-preview",
    "google/gemini-3-pro-image-preview",
    "cloud-ollama/qwen3-next:80b",
    "cloud-ollama/qwen3-vl:235b",
    "cloud-ollama/qwen3-coder:480b",
    "cloud-ollama/devstral-2:123b",
    "cloud-ollama/gemini-3-flash-preview",
    "moonshot/kimi-k2-0711-preview",
    "moonshot/kimi-latest",
    "moonshot/kimi-thinking-preview",
  ])("names %s as withdrawn", (ref) => {
    expect(isRemovedModel(ref)).toBe(true);
  });

  it("matches an unqualified pattern on both the full ref and the bare id", () => {
    expect(isRemovedModel("gpt-5.3-codex")).toBe(true);
    expect(isRemovedModel("openai-codex/gpt-5.3-codex")).toBe(true);
  });

  it("trims surrounding whitespace before deciding", () => {
    expect(isRemovedModel("  openai-codex/gpt-5.3-codex  ")).toBe(true);
  });

  it.each([
    // Anchoring: a suffixed variant is a DIFFERENT model. gpt-5.3-codex-spark
    // is still curated and must go to the staleness path, which repoints it,
    // rather than being dropped.
    ["gpt-5.3-codex-spark", "a suffixed variant of a withdrawn base id"],
    ["openai-codex/gpt-5.3-codex-spark", "the same, provider-qualified"],
    ["gpt-5.3-codex-mini", "another suffixed variant"],
    // Provider qualification: the same ids are live on a local Ollama server.
    ["ollama/qwen3-next:80b", "an Ollama Cloud id on the local Ollama provider"],
    ["qwen3-coder:480b", "the bare form of a provider-qualified pattern"],
    ["google-vertex/gemini-3-pro-image-preview", "a Google preview id on Vertex"],
    // Kimi-named models on other surfaces are untouched (header says so).
    ["cloud-ollama/kimi-latest", "a Kimi-named model on another provider"],
    ["venice/kimi-k2-thinking", "the same on a third provider"],
    // Still-resolving Moonshot ids: the header defers these to the 2026-08-31
    // sunset, so a change to that decision fails here rather than silently.
    ["moonshot/kimi-k2.5", "an id deliberately NOT yet on the list"],
    ["moonshot/moonshot-v1-8k", "the moonshot-v1 series, also deferred"],
    // Ordinary live models.
    ["anthropic/claude-opus-4-8", "a current model"],
    ["", "an empty ref"],
  ])("does not name %s as withdrawn (%s)", (ref) => {
    expect(isRemovedModel(ref)).toBe(false);
  });
});

describe("REMOVED_MODEL_PATTERNS", () => {
  it("anchors every pattern at the end", () => {
    // The rule the header states. Without `$` a base-id pattern also takes
    // every suffixed variant, which would drop pins that should be repointed.
    for (const pattern of REMOVED_MODEL_PATTERNS) {
      expect(pattern.source, `unanchored pattern: ${pattern}`).toMatch(/\$$/);
    }
  });

  it("is case-insensitive throughout", () => {
    for (const pattern of REMOVED_MODEL_PATTERNS) {
      expect(pattern.flags, `pattern missing /i: ${pattern}`).toContain("i");
    }
    expect(isRemovedModel("OpenAI-Codex/GPT-5.3-CODEX")).toBe(true);
  });

  it("carries no global flag, which would make matching stateful across calls", () => {
    // `RegExp.prototype.test` with /g advances lastIndex, so the same ref would
    // alternate true/false across calls. `some(re => re.test(ref))` is called
    // once per config slot on every boot, so this would be a live defect.
    for (const pattern of REMOVED_MODEL_PATTERNS) {
      expect(pattern.flags, `pattern has /g: ${pattern}`).not.toContain("g");
    }
    expect(isRemovedModel("gpt-5.3-codex")).toBe(true);
    expect(isRemovedModel("gpt-5.3-codex")).toBe(true);
  });
});
