/**
 * The host rules as a run of file blocks, for every route where Player One
 * writes the prompt but the force-loaded skills do not reach: a custom base
 * prompt, an agent without skill preload, the claude-cli system prompt, the
 * Fast voice instructions and the coding harnesses' first prompt
 * (first-prompt.ts).
 *
 * Each rule renders as `## <name>/SKILL.md` and its body, the same bytes the
 * force-loaded block gives it (agents/prompt/skills-sections.ts). Each body is
 * read from the operator packages first and then from the bundle, never from a
 * workspace, custom, global or project copy: a tenant cannot shadow the host's
 * rules here, and a package's replacement is what every route sends.
 *
 * No host path and no version appear, and the packages change only on a
 * restart, so the run is cached for the package set and is byte-identical on
 * every call.
 */

import fs from "node:fs";
import path from "node:path";
import { joinPromptFileBlocks, renderPromptFileBlock, stripFrontmatter } from "../../agents/prompt/file-blocks.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { createTaggedLogger } from "../../logging/tagged-log.js";
import { bundledHostRuleFiles } from "./bundled.js";
import { hostRuleNames } from "./force-load.js";
import type { OperatorExtension } from "./load.js";
import { operatorSkillLegs } from "./skills.js";

const SKILL_FILE = "SKILL.md";

let rendered = new WeakMap<readonly OperatorExtension[], string>();
let warnedMissing = new Set<string>();

function readFirst(files: readonly string[]): string {
  for (const file of files) {
    try {
      const content = fs.readFileSync(file, "utf8");
      if (content) {
        return content;
      }
    } catch {
      // Not shipped here: try the next source.
    }
  }
  return "";
}

/** One rule's block, or empty, with one warning per process, when no source holds it. */
function renderHostRule(packages: readonly OperatorExtension[], name: string): string {
  const operatorFiles = operatorSkillLegs(packages, name).map((leg) => path.join(leg.dir, SKILL_FILE));
  const body = stripFrontmatter(readFirst([...operatorFiles, ...bundledHostRuleFiles(name)]));
  if (body) {
    return renderPromptFileBlock(`${name}/${SKILL_FILE}`, body);
  }
  if (!warnedMissing.has(name)) {
    warnedMissing.add(name);
    createTaggedLogger(createSubsystemLogger("plugins/operator-extensions"), "operator-extensions").warn(
      { evt: "host-rules-skill-missing", skill: name },
      "a host rule has no body in the operator packages or the bundle, so the routes that carry host rules go without it",
    );
  }
  return "";
}

/** `nano-guard`, then each package's added skills, as file blocks. Empty when none of them can be read. */
export function renderHostRuleBlocks(packages: readonly OperatorExtension[]): string {
  let run = rendered.get(packages);
  if (run === undefined) {
    run = joinPromptFileBlocks(hostRuleNames(packages).map((name) => renderHostRule(packages, name)));
    rendered.set(packages, run);
  }
  return run;
}

/** Test seam: read the rules again on the next call, and warn again. */
export function resetHostRulesForTest(): void {
  rendered = new WeakMap();
  warnedMissing = new Set();
}
