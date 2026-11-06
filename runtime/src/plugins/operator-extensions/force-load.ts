/**
 * What the install's operator packages do to the force-loaded skills, as
 * plain list logic (private-repo/1p/plans/install-extensions/PLAN.md, "Host rules").
 *
 * The host rules are the skills that hold on every route where Player One
 * writes the prompt: the core `nano-guard`, then each package's
 * `forceLoad.add` skills in package id order. A package adds to them and can
 * replace any bundled skill by shipping the same name; nothing removes one.
 *
 * Pure: the packages are read once per process (state.ts), so the same
 * packages always give the same lists and the same prompt bytes.
 */

import type { OperatorExtension } from "./load.js";

/** The core host rules, in prompt order. They are in every ordinary and sandboxed force-load list. */
export const CORE_HOST_RULES: readonly string[] = ["nano-guard"];

/** Every package's added skills: package id order, declaration order, the first claim of a name kept. */
export function operatorForceLoadAdds(packages: readonly OperatorExtension[]): string[] {
  return [...new Set(packages.flatMap((pkg) => pkg.forceLoadAdd))];
}

/** The host rules in prompt order: the core rules, then the packages' additions. */
export function hostRuleNames(packages: readonly OperatorExtension[]): string[] {
  return [...new Set([...CORE_HOST_RULES, ...operatorForceLoadAdds(packages)])];
}

/**
 * A force-load list with the additions appended, wherever it carries a core
 * host rule; any other list (passthrough, Engram's empty default) is returned
 * as it is. An addition the list already names is moved to its fixed place at
 * the end, so the bytes do not depend on what a tenant's prompt-config.json
 * holds.
 */
export function withForceLoadAdds(list: readonly string[], adds: readonly string[]): string[] {
  if (adds.length === 0 || !CORE_HOST_RULES.some((name) => list.includes(name))) {
    return [...list];
  }
  const added = new Set(adds);
  return [...list.filter((name) => !added.has(name)), ...adds];
}
