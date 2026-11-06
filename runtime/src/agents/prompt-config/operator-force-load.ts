/**
 * The install's operator packages applied to force-loaded skill lists
 * (private-repo/1p/plans/install-extensions/PLAN.md, "Host rules"). config.ts calls these
 * at the end of `getEffectiveSkillsConfig`, the one place every prompt build
 * takes its list from, so nothing a package adds is ever written into a
 * tenant's prompt-config.json, and nothing a tenant writes there removes it.
 *
 * Also here: which persisted nano-* names are stale. `nano-` is the core's
 * namespace (a project cannot ship one, skills_load and search skip them), so
 * a nano-* name that neither the bundle nor an operator package provides is a
 * skill that left the image or a package that left the install, and is
 * dropped rather than reported as a miss on every agent that saved it.
 */

import { getBundledSkillNames } from "../../plugins/operator-extensions/bundled.js";
import { operatorForceLoadAdds, withForceLoadAdds } from "../../plugins/operator-extensions/force-load.js";
import type { OperatorExtensionSet } from "../../plugins/operator-extensions/load.js";
import { FORCE_LOAD_ADD_PREFIX } from "../../plugins/operator-extensions/manifest.js";
import { operatorSkillNames } from "../../plugins/operator-extensions/skills.js";
import { getOperatorExtensions } from "../../plugins/operator-extensions/state.js";

type InstallForceLoads = { set: OperatorExtensionSet; adds: readonly string[]; provided?: ReadonlySet<string> };

// Keyed on the set's identity: it is read once per process, and the test seam
// installs a new object, which is what invalidates this.
let install: InstallForceLoads | undefined;

function installForceLoads(): InstallForceLoads {
  const set = getOperatorExtensions();
  if (install?.set !== set) {
    install = { set, adds: operatorForceLoadAdds(set.packages) };
  }
  return install;
}

/** The skills the install's packages add, in prompt order. */
export function installForceLoadAdds(): readonly string[] {
  return installForceLoads().adds;
}

/** The list with the install's additions appended, wherever it carries `nano-guard`. */
export function withOperatorForceLoads(list: readonly string[]): string[] {
  return withForceLoadAdds(list, installForceLoadAdds());
}

/**
 * A nano-* name that neither the bundle nor any operator package provides.
 * Nothing is stale when the bundle cannot be read: that is not the same as a
 * skill having left it.
 */
export function isStaleForceLoadedSkill(name: string): boolean {
  if (!name.startsWith(FORCE_LOAD_ADD_PREFIX)) {
    return false;
  }
  const bundled = getBundledSkillNames();
  if (!bundled || bundled.has(name)) {
    return false;
  }
  const current = installForceLoads();
  current.provided ??= operatorSkillNames(current.set.packages);
  return !current.provided.has(name);
}
