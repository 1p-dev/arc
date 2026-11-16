/**
 * What every tool of a run is wrapped in before the agent loop gets it, innermost first: the before-tool-call
 * hook, the run's abort signal, and, for the `nodes` tool, the order of its calls to the person's computer.
 *
 * The order is last on purpose. The agent loop starts the calls of one message in the order the model wrote
 * them, but the hook awaits (loop detection, and plugin hooks that take as long as they take) before a call
 * reaches the tool, so anything inside the hook sees the calls in the order their hooks came back. The order
 * wrapper takes each call's place before any of that.
 */

import { inheritPluginToolMeta } from "../plugins/tool-provenance.js";
import { wrapToolWithAbortSignal } from "./pi-tools.abort.js";
import { wrapToolWithBeforeToolCallHook } from "./pi-tools.before-tool-call.js";
import type { AnyAgentTool } from "./tools/common.js";
import { orderDesktopCalls } from "./tools/nodes-tool.order.js";

export type ToolRunWrapContext = NonNullable<Parameters<typeof wrapToolWithBeforeToolCallHook>[1]> & {
  abortSignal?: AbortSignal;
};

export function wrapToolsForRun(tools: readonly AnyAgentTool[], ctx: ToolRunWrapContext): AnyAgentTool[] {
  const { abortSignal, ...hookContext } = ctx;
  return tools.map((tool) => {
    let wrapped = inheritPluginToolMeta(tool, wrapToolWithBeforeToolCallHook(tool, hookContext));
    if (abortSignal) {
      wrapped = inheritPluginToolMeta(wrapped, wrapToolWithAbortSignal(wrapped, abortSignal));
    }
    return tool.name === "nodes" ? inheritPluginToolMeta(wrapped, orderDesktopCalls(wrapped, abortSignal)) : wrapped;
  });
}
