/**
 * The bootstrap-files block of the context phase: the enabled standard and
 * custom workspace files under `## <filename>` headings, read through the
 * stat cache. Split out of builder-hook.ts (plugin-migration chunk 22, the
 * large-file ruling), bodies verbatim by line range.
 */
import * as nodePath from "path";
import { readFileCached } from "../../infra/file-cache.js";
import {
  FORCE_DISABLED_FILES,
  STANDARD_BOOTSTRAP_FILES,
  getEnabledCustomFiles,
  isBootstrapFileEnabled,
  resolveWorkspaceCustomBootstrapPath,
  type PromptConfig,
} from "../prompt-config/config.js";
import { joinPromptFileBlocks, renderPromptFileBlock } from "./file-blocks.js";
import { FIRST_RUN_SETUP_SKILL, renderOnboardingSkill } from "./onboarding-skills.js";

// --- Bootstrap files (rendered ourselves under custom mode) ----------
// Read each enabled bootstrap file from the workspace and concatenate them
// as named file blocks: a `## <filename>` header and a `---` rule between
// files. file-blocks.ts owns both shapes, shared with the force-loaded
// skills block, so every whole file in the prompt is bounded the same way.
// No `# Project Context` wrapper, no `## Workspace Files (injected)`
// preamble. Force-disabled files (SOUL.md / IDENTITY.md / TOOLS.md) are
// skipped regardless of config, matching the legacy bootstrap-strip patches.
// Strip HTML comments + the leading H1-that-matches-filename so we can
// detect "content-empty" files (templates that are only dev comments).
function hasMeaningfulContent(filename: string, raw: string): boolean {
  const noComments = raw.replace(/<!--[\s\S]*?-->/g, "");
  const baseName = filename.replace(/\.md$/i, "");
  const noTitleH1 = noComments.replace(new RegExp(`^#\\s+${baseName}\\b.*$`, "mi"), "");
  return noTitleH1.trim().length > 0;
}

function isMemoryBootstrapFilename(name: string): boolean {
  return /^memory\.md$/i.test(name.trim());
}

export async function buildBootstrapBlock(params: {
  promptConfig: PromptConfig;
  workspaceDir: string;
  rendersHierarchy: boolean;
  /**
   * The operator's block (`./operator-section.ts`), placed straight after
   * ROLE.md's slot whether or not ROLE.md renders: who the agent is, then who
   * it works for.
   */
  operatorBlock?: string;
  /** Omit `MEMORY.md` / `memory.md` (`withholdsMemoryNotes`, `./operator-section.ts`). */
  omitMemoryFile?: boolean;
  /**
   * Put `first-run-setup` beside BOOTSTRAP.md. Off unless asked for: the skill
   * names host tools and renames the main agent, so it is only for the main
   * agent on a turn its operator may drive (`builder-hook.ts`).
   */
  includeFirstRunSetup?: boolean;
}): Promise<string> {
  const { promptConfig, workspaceDir, rendersHierarchy, operatorBlock, omitMemoryFile, includeFirstRunSetup } = params;
  const parts: string[] = [];
  for (const filename of STANDARD_BOOTSTRAP_FILES) {
    const block = await readStandardFileBlock({
      filename,
      promptConfig,
      workspaceDir,
      rendersHierarchy,
      omitMemoryFile,
    });
    if (block) {
      parts.push(block);
      // BOOTSTRAP.md marks a setup that is not saved yet, so the skill it names
      // is here on exactly the turns the file is: `onboarding_complete` removes
      // the file, and the skill goes with it.
      const setupSkill =
        includeFirstRunSetup && filename === "BOOTSTRAP.md" ? renderOnboardingSkill(FIRST_RUN_SETUP_SKILL) : "";
      if (setupSkill) {
        parts.push(setupSkill);
      }
    }
    if (filename === "ROLE.md" && operatorBlock) {
      parts.push(operatorBlock);
    }
  }
  for (const custom of getEnabledCustomFiles(promptConfig)) {
    const customBase = nodePath.basename(custom.replace(/\\/g, "/"));
    if (omitMemoryFile && isMemoryBootstrapFilename(customBase)) {
      continue;
    }
    const safePath = await resolveWorkspaceCustomBootstrapPath(workspaceDir, custom);
    if (!safePath) {
      continue;
    }
    const content = await readFileCached(safePath);
    const trimmed = content?.trim();
    if (trimmed && hasMeaningfulContent(customBase, trimmed)) {
      parts.push(renderPromptFileBlock(custom, trimmed));
    }
  }
  return joinPromptFileBlocks(parts);
}

async function readStandardFileBlock(params: {
  filename: string;
  promptConfig: PromptConfig;
  workspaceDir: string;
  rendersHierarchy: boolean;
  omitMemoryFile?: boolean;
}): Promise<string | undefined> {
  const { filename, promptConfig, workspaceDir, rendersHierarchy, omitMemoryFile } = params;
  if (omitMemoryFile && isMemoryBootstrapFilename(filename)) {
    return undefined;
  }
  // STANDARD = ALWAYS_LOADED (BOOTSTRAP.md, for onboarding) + TOGGLEABLE
  // (AGENTS.md, ROLE.md, MEMORY.md, etc.). isBootstrapFileEnabled returns
  // true unconditionally for ALWAYS_LOADED so the user can't disable them.
  // Reads go through the stat-validated file cache: edits still apply on
  // the very next turn (mtime check per read), missing files skip as
  // before (readFileCached returns null).
  if (FORCE_DISABLED_FILES.includes(filename)) {
    return undefined;
  }
  // AGENTS.md is the third persistent instruction scope. For agents that
  // get the hierarchy it is rendered by the instruction section below,
  // right after the site and project files, so all three keep their
  // locked order under their own scope headings; rendering it here too
  // would inject it twice. Sandbox and engram agents skip the hierarchy
  // and keep their own AGENTS.md here, which is all they ever see.
  if (filename === "AGENTS.md" && rendersHierarchy) {
    return undefined;
  }
  if (!isBootstrapFileEnabled(promptConfig, filename)) {
    return undefined;
  }
  const content = await readFileCached(nodePath.join(workspaceDir, filename));
  const trimmed = content?.trim();
  return trimmed && hasMeaningfulContent(filename, trimmed) ? renderPromptFileBlock(filename, trimmed) : undefined;
}
