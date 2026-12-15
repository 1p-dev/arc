import type { AgentTool } from "@earendil-works/pi-agent-core";
import { toToolDefinitions, type ToolExecutedHookEvent } from "../pi-tool-definition-adapter.js";
import type { HookContext } from "../pi-tools.before-tool-call.js";
import type { ToolResultMaskScope } from "../tool-result-mask/apply.js";

// We always pass tools via `customTools` so our policy filtering, sandbox integration,
// and extended toolset remain consistent across providers.
type AnyAgentTool = AgentTool;

export function splitSdkTools(options: {
  tools: AnyAgentTool[];
  sandboxEnabled: boolean;
  /** The chat whose tool results are masked (`toToolDefinitions`); none, none masked. */
  maskScope?: ToolResultMaskScope;
  /** Run hook context forwarded to unwrapped tools (e.g. bundled MCP and LSP tools). */
  hookContext?: HookContext;
  /** Optional post-execute observer awaited before returning the tool result (`exec-repo-nudge.ts`). */
  onToolExecuted?: (event: ToolExecutedHookEvent) => void | Promise<void>;
}): {
  builtInTools: AnyAgentTool[];
  customTools: ReturnType<typeof toToolDefinitions>;
} {
  const { tools } = options;
  return {
    builtInTools: [],
    customTools: toToolDefinitions(tools, {
      maskScope: options.maskScope,
      hookContext: options.hookContext,
      onToolExecuted: options.onToolExecuted,
    }),
  };
}
