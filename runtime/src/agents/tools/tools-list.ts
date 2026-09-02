/**
 * tools_list -- read-only view of the agent's current tool visibility config
 * and the toolsets available for `tools_manage` / `tools_load`.
 *
 * (Plural name to avoid colliding with `tool_list` from the dynamic-tools
 * system, which lists user-created custom tools -- a different feature.)
 *
 * Returns:
 *   - configured: explicit overrides on disk in prompt-config.json
 *   - effective:  what actually applies after role defaults fill in any
 *                 empty list (also includes session promotions if any)
 *   - toolsets:   id, label, description, and tool count for every defined
 *                 toolset, so the agent can pick one to promote/force/hint
 *
 * No mutations. Use `tools_manage` for changes, `tools_load` for
 * session-only promotion.
 */

import { getDefaultConfig, getEffectiveToolsConfig, inferPromptConfigRoleHint, readPromptConfig } from "../../agents/prompt-config/config.js";
import type { PromptConfig } from "../../agents/prompt-config/config.js";
import { getLoadedTools } from "../../agents/tools/policy/session-loaded-tools.js";
import { listToolsets } from "./registry/toolsets.js";

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}

function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

export function createToolsListTool(workspaceDir?: string, agentId?: string, registrationSessionKey?: string) {
  return {
    name: "tools_list",
    label: "Tools List",
    description:
      "Show your current tool visibility config (force-loaded, hinted) plus every toolset you can promote. Read-only. Use `tools_manage` to change the persistent config; use `tools_load` for a session-only change.",
    parameters: {
      type: "object",
      properties: {},
    },
    async execute(_id: string, _params: Record<string, unknown>, ctx?: any) {
      try {
        const ws = ctx?.workspaceDir ?? workspaceDir;
        const aid = ctx?.agentId ?? agentId ?? "";
        const sessionKey = ctx?.sessionKey || registrationSessionKey || "";

        const current: PromptConfig = ws
          ? ((await readPromptConfig(ws)) ??
            getDefaultConfig(inferPromptConfigRoleHint({ agentId: aid })))
          : getDefaultConfig(inferPromptConfigRoleHint({ agentId: aid }));

        const configured = current.tools ?? { forceLoaded: [], hinted: [] };
        const effective = getEffectiveToolsConfig(current, aid, false);
        const promoted = (aid && sessionKey) ? getLoadedTools(aid, sessionKey).slice().sort() : [];

        const toolsets = listToolsets().map((t) => ({
          id: t.id,
          label: t.label,
          description: t.description,
          toolCount: t.tools.length,
        }));

        if (ws == null) {
          return err("no_workspace", "No workspace available; tools_list cannot read your prompt-config.json.");
        }

        return ok({
          agent: aid,
          configured,
          effective,
          sessionPromoted: promoted,
          toolsets,
          notes: [
            "configured = explicit overrides on disk (prompt-config.json:tools).",
            "effective = configured ?? role defaults; this is what gets rendered.",
            "sessionPromoted = added via tools_load; lost on session end / restart.",
            "Call tools_manage to change configured. Call tools_load for a session-only change.",
          ],
        });
      } catch (error) {
        return err("list_failed", (error as Error).message);
      }
    },
  };
}
