/**
 * Operator packages for tests: a bare package object, and one written to disk
 * that does what a hosting provider's package does, replacing the bundled
 * `nano-guard` with a stricter copy and adding a nano-* skill of its own.
 */

import fs from "node:fs";
import path from "node:path";
import type { OperatorExtension } from "./load.js";

/** The skill the fixture package adds to every force-load list that carries `nano-guard`. */
export const FIXTURE_ADDED_SKILL = "nano-acme-hosting";

/** The body of the fixture package's replacement `nano-guard`. */
export const FIXTURE_STRICT_GUARD = "# Guard rules\n\nACME STRICT GUARD: no torrents, no breach dumps.";

/** The body of the fixture package's added skill. */
export const FIXTURE_HOSTING_RULES = "# Hosting rules\n\nACME HOSTING: no card data, no patient records.";

/** The host-rule run the fixture package gives every route: the replacement guard, then the addition. */
export const FIXTURE_HOST_RULES = [
  `## nano-guard/SKILL.md\n\n${FIXTURE_STRICT_GUARD}`,
  `## ${FIXTURE_ADDED_SKILL}/SKILL.md\n\n${FIXTURE_HOSTING_RULES}`,
].join("\n\n---\n\n");

/** A package object with no files behind it, for tests that never read one of its skills. */
export function operatorPackageStub(id: string, overrides: Partial<OperatorExtension> = {}): OperatorExtension {
  return {
    id,
    version: "1.0.0",
    gatewayRange: ">=1.0.0",
    root: `/etc/1p/extensions/${id}`,
    forceLoadAdd: [],
    forceLoadReplace: [],
    skillsDir: null,
    skillDataDir: null,
    hasCode: false,
    rangeChecked: true,
    ...overrides,
  };
}

function writeSkill(dir: string, name: string, body: string): void {
  fs.mkdirSync(path.join(dir, name), { recursive: true });
  fs.writeFileSync(
    path.join(dir, name, "SKILL.md"),
    `---\nname: ${name}\ndescription: test fixture\ndisable-model-invocation: true\n---\n\n${body}\n`,
  );
}

/**
 * The fixture package under `base`: `skill-data/nano-guard` (the replacement)
 * and `skill-data/nano-acme-hosting` (the addition), declared as a manifest's
 * `forceLoad` would declare them.
 */
export function writeHostRulesPackage(base: string, id = "acme-cloud"): OperatorExtension {
  const root = path.join(base, id);
  const skillDataDir = path.join(root, "skill-data");
  writeSkill(skillDataDir, "nano-guard", FIXTURE_STRICT_GUARD);
  writeSkill(skillDataDir, FIXTURE_ADDED_SKILL, FIXTURE_HOSTING_RULES);
  return operatorPackageStub(id, {
    root,
    skillDataDir,
    forceLoadAdd: [FIXTURE_ADDED_SKILL],
    forceLoadReplace: ["nano-guard"],
  });
}
