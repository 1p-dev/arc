/**
 * The install's operator packages applied to force-loaded skill lists
 * (planning/install-extensions/PLAN.md, "Host rules"). config.ts calls these
 * at the end of `getEffectiveSkillsConfig`, the one place every prompt build
 * takes its list from, so nothing a package adds is ever written into a
 * tenant's prompt-config.json, and nothing a tenant writes there removes it.
 */

import { operatorForceLoadAdds, withForceLoadAdds } from "../../plugins/operator-extensions/force-load.js";
import type { OperatorExtensionSet } from "../../plugins/operator-extensions/load.js";
import { getOperatorExtensions } from "../../plugins/operator-extensions/state.js";

type InstallForceLoads = { set: OperatorExtensionSet; adds: readonly string[] };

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
