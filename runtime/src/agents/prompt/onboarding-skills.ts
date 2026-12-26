/**
 * The first-run skills the runtime puts in the prompt itself, so that nothing
 * depends on the agent loading them: `first-run-greeting` in the greeting
 * turn's small prompt, and `first-run-setup` beside BOOTSTRAP.md for as long as
 * that file is there, which is until setup is saved.
 *
 * Each is read from the image's own copy, never through the skill lookup: a
 * project, workspace or custom skill of the same name must not stand in for the
 * steps that get a new operator past the setup screen. The copy does not change
 * while the process runs, so a block that was read is kept, and its bytes are
 * the same on every turn.
 */
import fs from "node:fs";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { bundledHostRuleFiles } from "../../plugins/operator-extensions/bundled.js";
import { renderPromptFileBlock, stripFrontmatter } from "./file-blocks.js";

const log = createSubsystemLogger("prompt/onboarding-skills");

export const FIRST_RUN_GREETING_SKILL = "first-run-greeting";
export const FIRST_RUN_SETUP_SKILL = "first-run-setup";

export type OnboardingPromptSkill = typeof FIRST_RUN_GREETING_SKILL | typeof FIRST_RUN_SETUP_SKILL;

const rendered = new Map<OnboardingPromptSkill, string>();
const warned = new Set<OnboardingPromptSkill>();

function readShippedBody(files: readonly string[]): string {
  for (const file of files) {
    try {
      const body = stripFrontmatter(fs.readFileSync(file, "utf8"));
      if (body) {
        return body;
      }
    } catch {
      // Not shipped here: try the next place.
    }
  }
  return "";
}

/** The skill as a prompt file block, or empty, with one warning per process, when the image has no copy to read. */
export function renderOnboardingSkill(name: OnboardingPromptSkill): string {
  const kept = rendered.get(name);
  if (kept) {
    return kept;
  }
  const body = readShippedBody(bundledHostRuleFiles(name));
  if (body) {
    const block = renderPromptFileBlock(`${name}/SKILL.md`, body);
    rendered.set(name, block);
    return block;
  }
  if (!warned.has(name)) {
    warned.add(name);
    log.warn(`a first-run skill could not be read from the image: ${name}`, {
      evt: "onboarding-skill-missing",
      skill: name,
    });
  }
  return "";
}

/** Test seam: read the skills again on the next call, and warn again. */
export function resetOnboardingSkillsForTest(): void {
  rendered.clear();
  warned.clear();
}
