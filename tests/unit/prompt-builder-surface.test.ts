/**
 * Plugin-migration chunk 22: the export surface of the prompt-builder module
 * and its section leaves, pinned before the builder is split into modules.
 * A split's characteristic failure is a GAINED export (a private helper
 * another piece now needs) or a LOST one (a name whose body followed it into
 * a sibling); neither the seam parity nor the budget sees either.
 */
import { describe, expect, it } from "vitest";

const SURFACE: Record<string, string[]> = {
  "../../easyclaw/src/agents/prompt/builder-hook.js": ["installPromptBuilderHook"],
  "../../easyclaw/src/agents/prompt/bootstrap-hook.js": ["installAgentBootstrapHook"],
  "../../easyclaw/src/sessions/assistant-images-hooks.js": ["installAssistantImagesHook"],
  "../../easyclaw/src/sessions/assistant-images.js": ["detectAssistantImages", "rewriteImageBlocks", "saveAssistantImages"],
  "../../easyclaw/src/agents/prompt/skills-sections.js": ["buildCacheOrderedSkillSections", "buildForceLoadedSection", "buildHintedSection"],
  "../../easyclaw/src/agents/prompt/tools-sections.js": ["buildHintedToolsSection", "buildToolsetsSection"],
  "../../easyclaw/src/agents/prompt/system-paths.js": ["buildSystemPathPromptSections"],
  "../../easyclaw/src/agents/prompt/primary-memory.js": ["PRIMARY_MEMORY_READ_NOTE", "buildPrimaryMemoryReadSection"],
  "../../easyclaw/src/agents/prompt/helpers.js": ["getLatestUserText", "hasSiteContextMarker"],
};

describe("the prompt builder's export surface", () => {
  for (const [specifier, names] of Object.entries(SURFACE)) {
    it(`${specifier.split("/").at(-1)} exports exactly ${names.join(", ")}`, async () => {
      const mod = (await import(/* @vite-ignore */ specifier)) as Record<string, unknown>;
      expect(Object.keys(mod).toSorted()).toEqual([...names].toSorted());
    });
  }
});
