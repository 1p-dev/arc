/**
 * Which of a run's MCP tools reach the turn.
 *
 * They used to be appended after the per-turn allow list, every one of them on
 * every turn: 22 tools from one server were about 15 kB of a 57 kB tools
 * array on main, whatever the task. Now a server's tools are like any other
 * loadable tool. They join the run's tool universe, the turn decider sees
 * their names as it sees the registry's, and a tool is in the turn when the
 * session loaded it (on a model with a declared deferred universe, declared
 * deferred like the others). Two kinds still ride every turn, appended after
 * the allow list as before: a server the operator marked `resident: true`,
 * and `server_prompt`, which tells the agent which servers exist.
 */

import type { AnyAgentTool } from "../../tools/common.js";
import { permittedMcpToolNames } from "../../tools/policy/mcp-tools.js";
import type { ToolVisibilityTurnInputs } from "../../tools/policy/turn-allow-list.js";

export type BundleMcpTurnTools = {
  /** Appended after the allow list, every turn. */
  resident: AnyAgentTool[];
  /** Joined to the run's tool universe: in the turn when the session loaded them. */
  loadable: AnyAgentTool[];
};

export const NO_BUNDLE_MCP_TURN_TOOLS: BundleMcpTurnTools = { resident: [], loadable: [] };

/**
 * Split the run's MCP tools. The loadable ones are cut to what the agent's
 * policy leaves it (`permittedMcpToolNames`); without visibility inputs there
 * is no policy to read and no filter either, so all of them stay, as every
 * registry tool does on such a turn.
 */
export function splitBundleMcpTools(
  runtime: { tools: AnyAgentTool[]; residentToolNames?: ReadonlySet<string> } | undefined,
  inputs: ToolVisibilityTurnInputs | undefined,
): BundleMcpTurnTools {
  if (!runtime || runtime.tools.length === 0) {
    return NO_BUNDLE_MCP_TURN_TOOLS;
  }
  const residentNames = runtime.residentToolNames ?? new Set<string>();
  const resident = runtime.tools.filter((tool) => residentNames.has(tool.name));
  const candidates = runtime.tools.filter((tool) => !residentNames.has(tool.name));
  if (!inputs) {
    return { resident, loadable: candidates };
  }
  const permitted = new Set(
    permittedMcpToolNames(
      candidates.map((tool) => tool.name),
      { allowlist: inputs.allowlist, deny: inputs.toolPolicy?.deny },
    ),
  );
  return { resident, loadable: candidates.filter((tool) => permitted.has(tool.name)) };
}

/**
 * The decider's inputs with the run's loadable MCP tools on them: on the
 * registry, so a declared universe declares them, and on the allowlist, so a
 * session's load of one is allowed into the kernel. Nothing else moves, so a
 * run without MCP tools decides exactly as before.
 */
export function withLoadableMcpTools(
  inputs: ToolVisibilityTurnInputs | undefined,
  loadable: readonly AnyAgentTool[],
): ToolVisibilityTurnInputs | undefined {
  if (!inputs || loadable.length === 0) {
    return inputs;
  }
  const registry = new Set(inputs.registryToolNames);
  const names = loadable.map((tool) => tool.name).filter((name) => !registry.has(name));
  if (names.length === 0) {
    return inputs;
  }
  return {
    ...inputs,
    registryToolNames: [...inputs.registryToolNames, ...names],
    allowlist: inputs.allowlist === null ? null : [...inputs.allowlist, ...names],
  };
}
