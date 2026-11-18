import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../../test/helpers/models.js";
import { supportsXHighThinking } from "../../auto-reply/thinking.js";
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
   * carried; that list went too when github-copilot joined the catalogue
   * (2026-09-24), so its rows answer like every other provider's.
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
    // The OpenAI rows that list xhigh, found by what they are, never by id.
    const xhighIds = realCatalogue
      .all()
      .filter((handle) => handle.provider === "openai" && handle.row.effort?.levels.includes("xhigh"))
      .map((handle) => handle.id);
    expect(xhighIds.length).toBeGreaterThan(0);
    for (const modelId of xhighIds) {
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

  it("answers github-copilot from its catalogue rows, with no hook of its own", () => {
    // Its extension's id list went when github-copilot joined the catalogue, so
    // each row's own effort levels are the whole answer.
    expect(findContractProvider("github-copilot").supportsXHighThinking).toBeUndefined();
    const rows = realCatalogue.all().filter((model) => model.provider === "github-copilot");
    expect(rows.length).toBeGreaterThan(0);
    for (const model of rows) {
      expect({ modelId: model.id, xhigh: supportsXHighThinking(model.provider, model.id) }).toEqual({
        modelId: model.id,
        xhigh: model.row.effort?.levels.includes("xhigh") ?? false,
      });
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
  // absent on purpose: the player-one plugin owns their hook.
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
