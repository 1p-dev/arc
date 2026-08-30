/**
 * Plugin-migration chunk 22: the export surface of the prompt-builder module
 * and its section leaves, pinned before the builder is split into modules.
 * A split's characteristic failure is a GAINED export (a private helper
 * another piece now needs) or a LOST one (a name whose body followed it into
 * a sibling); neither the seam parity nor the budget sees either.
 */
import { describe, expect, it } from "vitest";

const SURFACE: Record<string, string[]> = {
  "../../plugin/src/hooks/prompt-builder.js": ["installPromptBuilderHook"],
  "../../plugin/src/hooks/agent-bootstrap.js": ["installAgentBootstrapHook"],
  "../../plugin/src/hooks/assistant-images.js": ["installAssistantImagesHook"],
  "../../plugin/src/assistant-images.js": ["detectAssistantImages", "rewriteImageBlocks", "saveAssistantImages"],
  "../../plugin/src/skills-prompt-builder.js": ["buildCacheOrderedSkillSections", "buildForceLoadedSection", "buildHintedSection"],
  "../../plugin/src/tools-prompt-builder.js": ["buildHintedToolsSection", "buildToolsetsSection"],
  "../../plugin/src/system-paths-prompt.js": ["buildSystemPathPromptSections"],
  "../../plugin/src/primary-memory-prompt.js": ["PRIMARY_MEMORY_READ_NOTE", "buildPrimaryMemoryReadSection"],
  "../../plugin/src/prompt-helpers.js": ["getLatestUserText", "hasSiteContextMarker"],
};

describe("the prompt builder's export surface", () => {
  for (const [specifier, names] of Object.entries(SURFACE)) {
    it(`${specifier.split("/").at(-1)} exports exactly ${names.join(", ")}`, async () => {
      const mod = (await import(/* @vite-ignore */ specifier)) as Record<string, unknown>;
      expect(Object.keys(mod).toSorted()).toEqual([...names].toSorted());
    });
  }
});
