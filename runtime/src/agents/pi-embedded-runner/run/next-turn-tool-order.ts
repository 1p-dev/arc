import type { PluginHookBeforePromptBuildResult } from "../../../plugins/types.js";
import {
  resolveTurnToolDispatch,
  type ToolVisibilityTurnInputs,
  type TurnToolUniverseOptions,
} from "../../tools/policy/turn-allow-list.js";
import { applyTurnToolsFilter, resolveTurnToolsFilter } from "./turn-tools-filter.js";

/**
 * The tool names the session's next turn renders, in its order, once the
 * session has also loaded `attached`: the allow list's tools (the role's
 * kernel, then the session's loads sorted by name, then any mode-forced tool),
 * then the resident MCP and LSP tools. Built by the same decision and the same
 * filter the attempt renders its own tools with (attempt.ts, `effectiveTools`),
 * for live attach to put a tool loaded mid-turn where that rendering will
 * (live-tool-attach.ts, `orderLikeNextTurn`).
 *
 * Undefined when the next turn would render no allow list from the decision
 * (no visibility inputs, or an empty decision): its order is then not the
 * decider's, and the attach appends as it always has.
 */
export function nextTurnToolNames(params: {
  inputs: ToolVisibilityTurnInputs | undefined;
  options: TurnToolUniverseOptions;
  /** The names this run attached, which the next turn reads as loaded. */
  attached: readonly string[];
  /** The tools phase's answer this turn rendered from: the plugin filters merged with the decision. */
  toolsPhaseResult: Pick<PluginHookBeforePromptBuildResult, "tools" | "toolVisibilityInputs"> | undefined;
  /** The run's tool universe, which the allow list is applied to (attempt.ts, `runTools`). */
  runToolNames: readonly string[];
  /** The resident MCP and LSP tools, rendered after the allow list (attempt.ts, `bundleTools`). */
  bundleToolNames: readonly string[];
}): string[] | undefined {
  if (!params.inputs) {
    return undefined;
  }
  const loadedTools = [...new Set([...params.inputs.loadedTools, ...params.attached])];
  const { kernel } = resolveTurnToolDispatch({ ...params.inputs, loadedTools }, params.options);
  if (kernel.length === 0) {
    return undefined;
  }
  const filter = resolveTurnToolsFilter({
    toolsPhaseResult: params.toolsPhaseResult,
    decidedAllow: kernel,
    failClosed: null,
  });
  const { tools } = applyTurnToolsFilter(
    params.runToolNames.map((name) => ({ name })),
    filter,
  );
  return [...tools.map((tool) => tool.name), ...params.bundleToolNames];
}
