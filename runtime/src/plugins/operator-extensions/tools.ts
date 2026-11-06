/**
 * Records the tools an operator package's code registers, so agents can find
 * and load them (private-repo/1p/plans/install-extensions/, phase 3).
 *
 * Called by the plugin registry when an operator record registers a tool. The
 * factory is probed once with the registry probe context, as the core
 * recorders do, and each definition it returns is checked, recorded in the
 * tool catalogue (tools_search, tools_load) and claimed for the package with
 * the roles its manifest names. The grant itself is read later, from the
 * claim (agents/tools/policy/operator-tool-grant.ts).
 *
 * Refused, one tool at a time and never the whole package:
 *  - a name outside the operator tool name rule (isOperatorToolName: one
 *    lowercase spelling, so no policy can read it as another tool's);
 *  - a core tool's name (#74), plain or with the core's `oc_` prefix, as the
 *    policy layers compare names: the catalogue (the built-in mirror and every
 *    core tool the core recorders probed), the core tool ids, the names core
 *    factories registered under and the sandbox jail floor;
 *  - a name another operator package claimed first (packages load in id
 *    order, so the outcome is the same on every boot);
 *  - a tool named after its own package, which a policy entry would read as
 *    the whole package;
 *  - a definition without a description, which the catalogue cannot hold, or
 *    a factory that needs a real run context to answer the probe.
 * Optional tools keep their ordinary meaning (built only for an allowlist that
 * names them) and are neither recorded nor granted; each is reported as a
 * warning, so the operator sees why it reaches no agent by default.
 */

import { JAIL_FLOOR } from "../../agents/sandbox/jail-floor.js";
import { isKnownCoreToolId } from "../../agents/tool-catalog.js";
import type { AnyAgentTool } from "../../agents/tools/common.js";
import {
  claimOperatorTool,
  isOperatorToolName,
  operatorToolClaim,
  refuseOperatorToolName,
} from "../../agents/tools/policy/operator-tool-claims.js";
import { getTool, recordPluginTool } from "../../agents/tools/registry/catalog.js";
import { registryProbeContext } from "../../agents/tools/registry/probe-context.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { createTaggedLogger } from "../../logging/tagged-log.js";
import { isCoreToolFactoryName } from "../core-registrations.js";
import type { PlayerOnePluginToolFactory, PluginDiagnostic } from "../types.js";
import { getOperatorExtensions, OPERATOR_EXTENSION_EVENTS } from "./state.js";

/** The prefix the runtime gives most built-in tools (agents/player-one-tools.ts). */
const CORE_TOOL_PREFIX = "oc_";

const reported = new Set<string>();

function logger() {
  return createTaggedLogger(createSubsystemLogger("plugins/operator-extensions"), "operator-extensions");
}

/**
 * Whether a core tool holds `name`, plain or with the core's prefix: the two
 * spellings the policy layers read as one name, for a name that already passed
 * isOperatorToolName. The catalogue's entry under the plain name is skipped
 * when this package recorded it itself, on an earlier load.
 */
function heldByCore(name: string, ours: boolean): boolean {
  const prefixed = `${CORE_TOOL_PREFIX}${name}`;
  return (
    isKnownCoreToolId(name) ||
    isCoreToolFactoryName(name) ||
    isCoreToolFactoryName(prefixed) ||
    JAIL_FLOOR.has(name) ||
    JAIL_FLOOR.has(prefixed) ||
    getTool(prefixed) !== undefined ||
    (!ours && getTool(name) !== undefined)
  );
}

function probe(factory: PlayerOnePluginToolFactory): AnyAgentTool[] | null {
  try {
    const resolved = factory(registryProbeContext() as Parameters<PlayerOnePluginToolFactory>[0]);
    if (!resolved) {
      return null;
    }
    return Array.isArray(resolved) ? resolved : [resolved];
  } catch {
    return null;
  }
}

export function recordOperatorTool(params: {
  packageId: string;
  factory: PlayerOnePluginToolFactory;
  optional: boolean;
  source: string;
  pushDiagnostic: (diagnostic: PluginDiagnostic) => void;
}): void {
  const refuse = (tool: string, reason: string, level: PluginDiagnostic["level"] = "error") => {
    const message = `operator tool refused (${params.packageId}): ${tool}: ${reason}`;
    params.pushDiagnostic({ level, pluginId: params.packageId, source: params.source, message });
    const key = `${params.packageId}:${tool}:${reason}`;
    if (!reported.has(key)) {
      reported.add(key);
      logger().warn(
        { evt: OPERATOR_EXTENSION_EVENTS.toolRefused, id: params.packageId, tool, reason },
        "operator tool refused",
      );
    }
  };

  if (params.optional) {
    const names = (probe(params.factory) ?? []).map((def) => {
      const name = typeof def?.name === "string" ? def.name : "";
      return isOperatorToolName(name) ? name : JSON.stringify(name.slice(0, 80));
    });
    for (const name of names.length > 0 ? names : ["-"]) {
      refuse(
        name,
        "an optional tool is neither recorded nor granted; it is built only for an allow list that names it",
        "warn",
      );
    }
    return;
  }
  const pkg = getOperatorExtensions().packages.find((candidate) => candidate.id === params.packageId);
  if (!pkg) {
    refuse("-", "not a loaded operator package");
    return;
  }
  const definitions = probe(params.factory);
  if (!definitions) {
    refuse("-", "the tool factory returned no definition for the registry probe");
    return;
  }
  const roles = pkg.toolRoles ?? null;
  for (const def of definitions) {
    const name = typeof def?.name === "string" ? def.name : "";
    if (!isOperatorToolName(name)) {
      refuse(
        JSON.stringify(name.slice(0, 80)),
        "a tool name is lowercase letters, digits, underscores and hyphens, starts with a letter, " +
          "and has no `oc_` prefix or alias spelling",
      );
      continue;
    }
    if (name === params.packageId) {
      // A policy entry naming a plugin id means every tool that plugin built.
      refuse(name, "a tool may not take its package's id");
      continue;
    }
    if (typeof def.description !== "string" || !def.description.trim()) {
      refuse(name, "the tool has no description");
      continue;
    }
    const claimant = operatorToolClaim(name)?.packageId;
    if (claimant !== undefined && claimant !== params.packageId) {
      refuse(name, `operator package ${claimant} claimed it first`);
      continue;
    }
    const ours = claimant === params.packageId;
    if (heldByCore(name, ours)) {
      if (ours) {
        refuseOperatorToolName(name);
      }
      refuse(name, "a core tool holds this name (#74)");
      continue;
    }
    const claim = claimOperatorTool(name, { packageId: params.packageId, roles });
    if (!claim.ok) {
      refuse(
        name,
        claim.reason === "claimed"
          ? `operator package ${claim.claimedBy} claimed it first`
          : "a core tool holds this name (#74)",
      );
      continue;
    }
    recordPluginTool(def);
    if (!ours) {
      logger().info(
        {
          evt: OPERATOR_EXTENSION_EVENTS.toolGranted,
          id: params.packageId,
          tool: name,
          roles: roles?.join(",") ?? "all",
        },
        "operator tool granted",
      );
    }
  }
}
