/**
 * Plugin-migration chunk 22: the export surface of the prompt-builder module
 * and its section leaves, pinned before the builder was split into modules,
 * and the split's pieces after it.
 * A split's characteristic failure is a GAINED export (a private helper
 * another piece now needs) or a LOST one (a name whose body followed it into
 * a sibling); neither the seam parity nor the budget sees either.
 */
import { describe, expect, it } from "vitest";

const SURFACE: Record<string, string[]> = {
  "../../runtime/src/agents/prompt/builder-hook.js": ["installPromptBuilderHook"],
  // The split's five pieces (chunk 22, the large-file ruling): each exports
  // its one entry point; the helpers the bodies took stay private.
  "../../runtime/src/agents/prompt/disk-safeguard-section.js": ["DISK_SAFEGUARD_SKILL", "buildDiskSafeguardDirective"],
  "../../runtime/src/agents/prompt/tools-phase.js": ["buildToolsPhaseResult"],
  "../../runtime/src/agents/prompt/skill-injections.js": ["buildSkillSections"],
  "../../runtime/src/agents/prompt/bootstrap-section.js": ["buildBootstrapBlock"],
  "../../runtime/src/agents/prompt/job-context.js": ["buildJobContext"],
  "../../runtime/src/agents/prompt/bootstrap-hook.js": ["installAgentBootstrapHook"],
  "../../runtime/src/sessions/assistant-images-hooks.js": ["installAssistantImagesHook"],
  "../../runtime/src/sessions/assistant-images.js": ["detectAssistantImages", "rewriteImageBlocks", "saveAssistantImages"],
  "../../runtime/src/agents/prompt/skills-sections.js": [
    "HINTED_SKILL_ROW_MAX_CHARS",
    "buildCacheOrderedSkillSections",
    "buildForceLoadedSection",
    "buildHintedSection",
    "renderForceLoadedSkill",
  ],
  "../../runtime/src/agents/prompt/tools-sections.js": ["buildHintedToolsSection", "buildToolsetsSection"],
  "../../runtime/src/agents/prompt/system-paths.js": ["buildSystemPathPromptSections"],
  "../../runtime/src/agents/prompt/primary-memory.js": ["PRIMARY_MEMORY_READ_NOTE", "buildPrimaryMemoryReadSection"],
  "../../runtime/src/agents/prompt/helpers.js": ["getLatestUserText", "hasSiteContextMarker"],
};

describe("the prompt builder's export surface", () => {
  for (const [specifier, names] of Object.entries(SURFACE)) {
    it(`${specifier.split("/").at(-1)} exports exactly ${names.join(", ")}`, async () => {
      const mod = (await import(/* @vite-ignore */ specifier)) as Record<string, unknown>;
      expect(Object.keys(mod).toSorted()).toEqual([...names].toSorted());
    });
  }
});
