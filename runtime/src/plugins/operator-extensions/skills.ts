/**
 * Operator extension skills: where a skill name could live inside the
 * install's operator packages. A package's `skills/` are searchable and
 * loadable; its `skill-data/` children are loadable only, like the shipped
 * skill-data tree. Operator skills outrank every other source for the same
 * name (planning/install-extensions/PLAN.md), so the resolver asks here first.
 *
 * Bodies are read in place from the root-owned package, never copied into the
 * config home, where the boot prune and the tenant's own writes could reach
 * them.
 */

import path from "node:path";
import type { OperatorExtension } from "./load.js";

export type OperatorSkillLeg = { dir: string; source: string };

/** The folders that would hold this skill, strongest first: package id order, `skills/` before `skill-data/`. */
export function operatorSkillLegs(packages: readonly OperatorExtension[], skillName: string): OperatorSkillLeg[] {
  return packages.flatMap((pkg) =>
    [pkg.skillsDir, pkg.skillDataDir]
      .filter((root): root is string => root !== null)
      .map((root) => ({ dir: path.join(root, skillName), source: `operator/${pkg.id}` })),
  );
}

/** The searchable skills roots, in package id order. */
export function operatorSearchableSkillRoots(packages: readonly OperatorExtension[]): string[] {
  return packages.flatMap((pkg) => (pkg.skillsDir ? [pkg.skillsDir] : []));
}
