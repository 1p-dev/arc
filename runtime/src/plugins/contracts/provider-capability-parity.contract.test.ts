import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { supportsXHighThinking } from "../../auto-reply/thinking.js";
import { supportsBuiltInXHighThinking } from "../../auto-reply/thinking.shared.js";
import { providerContractRegistry } from "./registry.js";

/**
 * Capability hooks answer a question that core ALSO answers on its own. Two
 * sources, one question, and until now nothing compared them.
 *
 * `supportsXHighThinking(provider, model)` is `builtIn || pluginHook`. Both
 * halves are hand-maintained model-id lists, and because the combinator is OR,
 * a list that drifts does not fail anywhere: it just quietly returns a
 * different answer than the other half would. The consequence is real, not
 * cosmetic. `xhigh` is DROPPED when this returns false:
 *
 *   src/auto-reply/reply/get-reply-run.ts:379
 *   src/cron/isolated-agent/run.ts:372
 *
 * So a model that loses its mark does not error, it silently reasons less.
 *
 * These tests need no network and no live models. They compare the paths.
 */

const runtimePackageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function readSource(relativePath: string): string {
  return fs.readFileSync(path.join(runtimePackageRoot, relativePath), "utf8");
}

/**
 * Pulls a `const NAME = [...] as const` string-array literal out of a source
 * file. Reading the source rather than importing is deliberate: the list is
 * module-private, and exporting it purely to be testable would widen a
 * fork-patched surface for no runtime benefit. It also means a NEW id added to
 * the list is picked up automatically, which a hard-coded probe set in this
 * file could never do.
 */
function readStringArrayConst(relativePath: string, constName: string): string[] {
  const source = readSource(relativePath);
  const match = new RegExp(`const\\s+${constName}[^=]*=\\s*\\[([^\\]]*)\\]`).exec(source);
  if (!match) {
    throw new Error(`${constName} not found in ${relativePath}; the guard cannot pass vacuously`);
  }
  return [...match[1].matchAll(/["']([^"']+)["']/g)].map((entry) => entry[1]);
}

function findContractProvider(providerId: string) {
  const entry = providerContractRegistry.find((candidate) => candidate.provider.id === providerId);
  if (!entry) {
    throw new Error(`provider ${providerId} is not in the bundled contract registry`);
  }
  return entry.provider;
}

describe("the catalogue answers xhigh; nobody hardcodes model ids", () => {
  /**
   * curated-models.ts states the rule where EffortSpec is defined: the
   * catalogue owns which effort levels a model distinguishes, and per-model
   * level tables must not be written anywhere else. It names the xhigh id lists
   * that used to live in thinking.shared.ts as the trap it is warning about.
   *
   * Those lists are gone as of 2026-08-16. Every id in them was either already
   * curated, so the branch could never run, or a retired model: only 5.5 and
   * 5.6 are in use, on the OpenAI API as well as the subscription surfaces.
   * github-copilot's two ids were a verbatim copy of the list its own extension
   * carries, so its hook still answers through the plugin path.
   *
   * This is the guard that keeps them gone. A baseline of known-dead entries
   * would only have let them rot in place.
   */
  it("leaves no per-model knowledge at all in the thinking fallbacks", () => {
    // Both shapes are banned here, because both were used. The id lists were
    // string literals; the Claude 4.6 family rules were regex literals, which a
    // string-only check would have walked straight past. They now live beside
    // the catalogue rows, so every effort decision is made in one file.
    const source = readSource("src/auto-reply/thinking.shared.ts");
    const modelReferences = [
      ...source.matchAll(/["'](gpt-[\d.]+[a-z0-9.-]*|claude-[a-z0-9.-]+)["']/gi),
      ...source.matchAll(/\/[^\n/]*(?:gpt-|claude-)[^\n]*\/[gimsuy]*/gi),
    ];
    expect(modelReferences.map((match) => match[0])).toEqual([]);
  });

  it("answers xhigh for the models in use, from the catalogue alone", () => {
    // No plugin registry is active here, so this is the plugin-less answer:
    // whatever a bare install would do.
    for (const modelId of ["gpt-6-sol", "gpt-6-astra"]) {
      expect({ modelId, xhigh: supportsXHighThinking("openai", modelId) }).toEqual({
        modelId,
        xhigh: true,
      });
    }
  });

  it("no longer claims xhigh for a retired model", () => {
    for (const modelId of ["gpt-5.4", "gpt-5.2", "gpt-4o-mini"]) {
      expect({ modelId, xhigh: supportsXHighThinking("openai", modelId) }).toEqual({
        modelId,
        xhigh: false,
      });
    }
    for (const modelId of ["gpt-5.4", "gpt-5.2-codex", "gpt-5.1-codex"]) {
      expect({ modelId, xhigh: supportsXHighThinking("openai-codex", modelId) }).toEqual({
        modelId,
        xhigh: false,
      });
    }
  });

  it("leaves github-copilot's uncurated ids to its own extension hook", () => {
    // Core no longer carries a copy. The extension is the single owner, and
    // this is what makes removing core's duplicate behaviour-neutral.
    const extensionIds = readStringArrayConst("extensions/github-copilot/index.ts", "COPILOT_XHIGH_MODEL_IDS");
    expect(extensionIds.length).toBeGreaterThan(0);
    const hook = findContractProvider("github-copilot").supportsXHighThinking;
    expect(typeof hook).toBe("function");
    for (const modelId of extensionIds) {
      expect({
        modelId,
        viaHook: hook?.({ provider: "github-copilot", modelId }),
        viaCore: supportsBuiltInXHighThinking("github-copilot", modelId),
      }).toEqual({ modelId, viaHook: true, viaCore: false });
    }
  });
});

describe("isModernModelRef coverage ledger", () => {
  // src/agents/live-model-filter.ts asks the plugin first and, when none
  // answers, the curated catalogue (isCuratedModel). Its only callers are the
  // live profile/smoke suites, where a false answer means the model is SKIPPED,
  // so a hook that answers false OVERRULES the catalogue and quietly drops
  // current models out of live coverage. anthropic lost its hook on 2026-09-24
  // for exactly that reason: its 4.x prefixes answered false for every current
  // Claude row, and the catalogue now answers for it. google and
  // google-gemini-cli lost theirs the same day: a "gemini-3" prefix is an id
  // rule the catalogue answers without. xai lost its hook too: its "grok-3",
  // "grok-4" and "grok-code-fast" prefixes answered false for Grok Build. zai's
  // "glm-5" and "glm-4.7" prefixes were an id rule the catalogue answers without.
  //
  // Pinning the set makes a change a visible edit. openai and openai-codex are
  // absent on purpose: the agency-agent plugin owns their hook.
  const PROVIDERS_WITH_MODERN_HOOK: string[] = [];

  it("matches the bundled providers that implement the hook", () => {
    const actual = providerContractRegistry
      .filter((entry) => typeof entry.provider.isModernModelRef === "function")
      .map((entry) => entry.provider.id)
      .toSorted();
    expect(actual).toEqual([...PROVIDERS_WITH_MODERN_HOOK].toSorted());
  });

  it("leaves the rest of the registry answering false, not throwing", () => {
    // The live filter treats "no hook" and "hook says no" identically. This
    // records that, so the silence is a decision rather than an oversight.
    const withoutHook = providerContractRegistry.filter(
      (entry) => typeof entry.provider.isModernModelRef !== "function",
    );
    expect(withoutHook.length).toBeGreaterThan(0);
    expect(withoutHook.map((entry) => entry.provider.id)).toContain("openai");
  });
});
