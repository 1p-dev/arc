/**
 * The process's operator extensions, read once and held for its lifetime.
 *
 * On a `Symbol.for` slot because the plugin loader can compile this module in
 * a graph of its own (agents/skills/sync.ts explains the failure mode): the
 * prompt builder, the skill resolver and the boot check must all see the same
 * set. Changing a package means restarting the gateway, as a package version
 * roll does on Kubernetes, which is also what keeps the prompt text a stable
 * cache prefix.
 */

import { createSubsystemLogger } from "../../logging/subsystem.js";
import { createTaggedLogger } from "../../logging/tagged-log.js";
import { getPlayerOneBuildInfo } from "../../platform/build-info.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { resolveOperatorExtensionDirs } from "./env.js";
import { loadOperatorExtensions, type OperatorExtensionSet } from "./load.js";

export const OPERATOR_EXTENSION_EVENTS = {
  loaded: "operator-extension-loaded",
  refused: "operator-extension-refused",
  rangeUnchecked: "operator-extension-range-unchecked",
  codeNotLoaded: "operator-extension-code-not-loaded",
} as const;

const STATE_KEY = Symbol.for("player-one.plugins.operator-extensions");

const state = resolveGlobalSingleton<{ set: OperatorExtensionSet | null }>(STATE_KEY, () => ({ set: null }));

const ROOT_UID = 0;

function logSet(set: OperatorExtensionSet): void {
  const log = createTaggedLogger(createSubsystemLogger("plugins/operator-extensions"), "operator-extensions");
  for (const pkg of set.packages) {
    log.info(
      {
        evt: OPERATOR_EXTENSION_EVENTS.loaded,
        id: pkg.id,
        version: pkg.version,
        promptBytes: pkg.prompt ? Buffer.byteLength(pkg.prompt) : 0,
        skills: Boolean(pkg.skillsDir),
        skillData: Boolean(pkg.skillDataDir),
      },
      "operator extension loaded",
    );
    if (!pkg.rangeChecked) {
      log.warn(
        { evt: OPERATOR_EXTENSION_EVENTS.rangeUnchecked, id: pkg.id, range: pkg.gatewayRange },
        "this gateway build carries no version, so the package's gateway range was not checked",
      );
    }
    if (pkg.hasCode) {
      log.warn(
        { evt: OPERATOR_EXTENSION_EVENTS.codeNotLoaded, id: pkg.id },
        "operator packages contribute prompt text and skills only; the package's code was not loaded",
      );
    }
  }
  for (const refusal of set.refused) {
    log.warn(
      { evt: OPERATOR_EXTENSION_EVENTS.refused, id: refusal.id ?? "-", path: refusal.path, reason: refusal.reason },
      "operator extension refused",
    );
  }
}

/** The operator extensions of this process, read on first use. */
export function getOperatorExtensions(): OperatorExtensionSet {
  if (!state.set) {
    state.set = loadOperatorExtensions({
      dirs: resolveOperatorExtensionDirs(),
      gatewayVersion: getPlayerOneBuildInfo().version,
      trustedUid: ROOT_UID,
    });
    logSet(state.set);
  }
  return state.set;
}

/** Test seam: install a set, or forget it so the next read loads afresh. */
export function setOperatorExtensionsForTest(set: OperatorExtensionSet | null): void {
  state.set = set;
}
