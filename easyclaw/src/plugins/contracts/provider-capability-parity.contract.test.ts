import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { supportsXHighThinking } from "../../auto-reply/thinking.js";
import { curatedEffortSpec } from "../../catalog/curated-models.js";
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

const easyclawRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/**
 * Pulls a `const NAME = [...] as const` string-array literal out of a source
 * file. Reading the source rather than importing is deliberate: BOTH of these
 * lists are module-private, and exporting them purely to be testable would
 * widen a fork-patched surface for no runtime benefit. It also means a NEW id
 * added to either list is picked up automatically, which a hard-coded probe
 * set in this file could never do.
 */
function readStringArrayConst(relativePath: string, constName: string): string[] {
  const source = fs.readFileSync(path.join(easyclawRoot, relativePath), "utf8");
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

describe("github-copilot xhigh model ids are duplicated and must stay in step", () => {
  // The same two ids are written out twice, in two packages, neither exported:
  //   easyclaw/extensions/github-copilot/index.ts  COPILOT_XHIGH_MODEL_IDS
  //   easyclaw/src/auto-reply/thinking.shared.ts   GITHUB_COPILOT_XHIGH_MODEL_IDS
  // github-copilot is the only bundled provider that carries BOTH a core list
  // and its own hook, so it is the only place the two can disagree today.
  const extensionIds = readStringArrayConst(
    "extensions/github-copilot/index.ts",
    "COPILOT_XHIGH_MODEL_IDS",
  );
  const coreIds = readStringArrayConst(
    "src/auto-reply/thinking.shared.ts",
    "GITHUB_COPILOT_XHIGH_MODEL_IDS",
  );

  it("reads both lists, so the comparison is not vacuous", () => {
    expect(extensionIds.length).toBeGreaterThan(0);
    expect(coreIds.length).toBeGreaterThan(0);
  });

  it("keeps the extension list and the core list identical", () => {
    expect([...extensionIds].sort()).toEqual([...coreIds].sort());
  });

  it("gives the same answer through the core path and the provider hook", () => {
    const hook = findContractProvider("github-copilot").supportsXHighThinking;
    expect(typeof hook).toBe("function");
    for (const modelId of new Set([...extensionIds, ...coreIds])) {
      const viaHook = hook?.({ provider: "github-copilot", modelId });
      const viaCore = supportsBuiltInXHighThinking("github-copilot", modelId);
      expect({ modelId, viaHook, viaCore }).toEqual({ modelId, viaHook: true, viaCore: true });
    }
  });

  it("agrees on a model that is in neither list", () => {
    const modelId = "gpt-4.1-not-a-real-xhigh-model";
    const hook = findContractProvider("github-copilot").supportsXHighThinking;
    expect(hook?.({ provider: "github-copilot", modelId })).toBe(false);
    expect(supportsBuiltInXHighThinking("github-copilot", modelId)).toBe(false);
  });
});

describe("openai and openai-codex keep a working core fallback", () => {
  // These two providers had their capability hooks LIFTED OUT of the bundled
  // extensions into the agency-agent plugin (plugin/extensions/easy-models),
  // so new GPT models ship without an openclaw rebuild. The plugin is not
  // loaded in this process, and it is not loaded in a plugin-less deployment
  // either, so core's own list is what answers there.
  //
  // The failure this catches: someone deletes core's list because "the plugin
  // owns it now". Nothing breaks in the fleet, because the plugin is loaded.
  // Every plugin-less install silently loses xhigh.
  const cases = [
    { provider: "openai", constName: "OPENAI_XHIGH_MODEL_IDS" },
    { provider: "openai-codex", constName: "OPENAI_CODEX_XHIGH_MODEL_IDS" },
  ] as const;

  for (const { provider, constName } of cases) {
    it(`answers xhigh for every ${provider} id core still lists`, () => {
      const ids = readStringArrayConst("src/auto-reply/thinking.shared.ts", constName);
      expect(ids.length).toBeGreaterThan(0);
      for (const modelId of ids) {
        expect({ modelId, xhigh: supportsXHighThinking(provider, modelId) }).toEqual({
          modelId,
          xhigh: true,
        });
      }
    });
  }

  it("does not mark an arbitrary model as xhigh", () => {
    expect(supportsXHighThinking("openai", "gpt-4o-mini")).toBe(false);
    expect(supportsXHighThinking("openai-codex", "gpt-4o-mini")).toBe(false);
  });
});

describe("the curated catalogue is the authority; the id lists are legacy", () => {
  // curated-models.ts states the rule at its EffortSpec definition: the
  // catalogue owns which effort levels a model distinguishes, and hardcoded
  // per-model level tables must not be reintroduced elsewhere -- naming these
  // very lists as the trap it is warning about.
  //
  // supportsBuiltInXHighThinking honours that: it asks curatedEffortSpec FIRST
  // and only reaches the hardcoded lists for ids the catalogue does not carry.
  // So an entry whose id IS curated can never fire. It is dead weight that
  // still reads as authoritative, and it is why the core lists and the
  // agency-agent plugin's lists look like they disagree: most of what differs
  // between them is unreachable on both sides.
  //
  // Baseline, measured 2026-08-16. Entries may be REMOVED as the lists are
  // cleaned up; a new one means someone hardcoded a level for a model the
  // catalogue already describes.
  const KNOWN_UNREACHABLE = new Set([
    "openai|gpt-5.4-pro",
    "openai|gpt-5.4-mini",
    "openai|gpt-5.4-nano",
  ]);

  const LISTS: Array<{ provider: string; constName: string }> = [
    { provider: "openai", constName: "OPENAI_XHIGH_MODEL_IDS" },
    { provider: "openai-codex", constName: "OPENAI_CODEX_XHIGH_MODEL_IDS" },
    { provider: "github-copilot", constName: "GITHUB_COPILOT_XHIGH_MODEL_IDS" },
  ];

  function unreachableEntries(): string[] {
    const found: string[] = [];
    for (const { provider, constName } of LISTS) {
      for (const id of readStringArrayConst("src/auto-reply/thinking.shared.ts", constName)) {
        if (curatedEffortSpec(provider, id)) {
          found.push(`${provider}|${id}`);
        }
      }
    }
    return found.sort();
  }

  it("still finds curated rows, so the check is not vacuous", () => {
    expect(curatedEffortSpec("openai", "gpt-5.5")?.levels).toContain("xhigh");
  });

  it("adds no new hardcoded level for a model the catalogue already carries", () => {
    expect(unreachableEntries().filter((entry) => !KNOWN_UNREACHABLE.has(entry))).toEqual([]);
  });

  it("keeps the baseline honest as the lists are trimmed", () => {
    const found = unreachableEntries();
    expect([...KNOWN_UNREACHABLE].filter((entry) => !found.includes(entry)).toSorted()).toEqual([]);
  });
});

describe("isModernModelRef coverage ledger", () => {
  // `isModernModelRef` has no core implementation: src/agents/live-model-filter.ts
  // asks the plugin and returns FALSE when no plugin answers. Its only callers
  // are the live profile/smoke suites, where a false answer means the model is
  // SKIPPED. A provider that loses this hook therefore does not fail a test, it
  // quietly drops out of live coverage while the suite still reports green.
  //
  // Pinning the set makes that a visible edit. openai and openai-codex are
  // absent on purpose: the agency-agent plugin owns their hook.
  const PROVIDERS_WITH_MODERN_HOOK = [
    "anthropic",
    "google",
    "google-gemini-cli",
    "minimax",
    "minimax-portal",
    "opencode",
    "opencode-go",
    "openrouter",
    "xai",
    "zai",
  ];

  it("matches the bundled providers that implement the hook", () => {
    const actual = providerContractRegistry
      .filter((entry) => typeof entry.provider.isModernModelRef === "function")
      .map((entry) => entry.provider.id)
      .sort();
    expect(actual).toEqual([...PROVIDERS_WITH_MODERN_HOOK].sort());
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
