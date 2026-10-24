/**
 * Required operator extensions: the gateway refuses to run without them.
 *
 * A host that ships a policy as an operator package lists it in
 * `PLAYER_ONE_REQUIRED_EXTENSIONS`; if the package is missing, refused or out
 * of range, the gateway exits at boot with one line naming it, rather than
 * serving agents that lack the policy. Nothing on the tenant's side can waive
 * this: the list is host-only, and `PLAYER_ONE_ALLOW_CRITICAL_PLUGIN_FAILURE`
 * is not consulted.
 */

import { createSubsystemLogger } from "../../logging/subsystem.js";
import { createTaggedLogger } from "../../logging/tagged-log.js";
import { resolveRequiredExtensionIds } from "./env.js";
import type { OperatorExtensionSet } from "./load.js";
import { getOperatorExtensions } from "./state.js";

export const REQUIRED_EXTENSION_MISSING_EVENT = "operator-extension-required-missing";

/** The required ids the set does not hold, each with why, in the order required. Pure. */
export function findMissingRequiredExtensions(
  required: readonly string[],
  set: OperatorExtensionSet,
): Array<{ id: string; reason: string }> {
  const loaded = new Set(set.packages.map((pkg) => pkg.id));
  return required
    .filter((id) => !loaded.has(id))
    .map((id) => ({
      id,
      reason: set.refused.find((refusal) => refusal.id === id)?.reason ?? `not found in ${set.dirs.join(", ")}`,
    }));
}

/** Boot gate. Exits the process when a required package is not loaded. */
export function enforceRequiredOperatorExtensions(exit: (code: number) => never = (code) => process.exit(code)): void {
  const required = resolveRequiredExtensionIds();
  const set = getOperatorExtensions();
  const missing = findMissingRequiredExtensions(required, set);
  if (missing.length === 0) {
    return;
  }
  const log = createTaggedLogger(createSubsystemLogger("plugins/operator-extensions"), "operator-extensions");
  for (const entry of missing) {
    log.error(
      { evt: REQUIRED_EXTENSION_MISSING_EVENT, id: entry.id, reason: entry.reason },
      "required operator extension is not loaded; the gateway will not start without it",
    );
  }
  exit(1);
}

type LoadedPluginRecord = { id: string; operatorExtension?: boolean; status: string; error?: string };

/** The required operator packages whose code the plugin loader could not load. Pure. */
export function findRequiredOperatorPluginFailures(
  required: readonly string[],
  plugins: readonly LoadedPluginRecord[],
): Array<{ id: string; reason: string }> {
  const wanted = new Set(required);
  return plugins
    .filter((plugin) => plugin.operatorExtension && wanted.has(plugin.id) && plugin.status === "error")
    .map((plugin) => ({ id: plugin.id, reason: plugin.error ?? "plugin load failed" }));
}

/** Boot gate after the plugin load: a required package whose code failed stops the process. */
export function enforceRequiredOperatorPluginLoads(
  plugins: readonly LoadedPluginRecord[],
  exit: (code: number) => never = (code) => process.exit(code),
): void {
  const failures = findRequiredOperatorPluginFailures(resolveRequiredExtensionIds(), plugins);
  if (failures.length === 0) {
    return;
  }
  const log = createTaggedLogger(createSubsystemLogger("plugins/operator-extensions"), "operator-extensions");
  for (const failure of failures) {
    log.error(
      { evt: REQUIRED_EXTENSION_MISSING_EVENT, id: failure.id, reason: failure.reason },
      "required operator extension's code did not load; the gateway will not start without it",
    );
  }
  exit(1);
}
