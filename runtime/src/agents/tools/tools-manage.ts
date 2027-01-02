/**
 * tools_manage -- mutate the agent's permanent tool visibility config.
 *
 * Persists to prompt-config.json so the change survives session ends and
 * runtime restarts. Use this when a tool or toolset is core to the agent's
 * role and should always be available, not just for the current session.
 *
 * Actions:
 *   force  -- add to forceLoaded (full schema on the API tools field every turn)
 *   hint   -- add to hinted (one-line row in the system-prompt table)
 *   remove -- drop from BOTH lists (back to discoverable, search-only)
 *   reset  -- clear both lists; agent falls back to role defaults
 *
 * Pass either `tool` (single name) or `toolset` (group id from tools_list).
 *
 * The persistent agent-wide allow list (resolved by agent-groups.ts and
 * written to 1p.json) remains the outer gate -- this tool decides
 * which of the agent's allowed tools get their schema attached, not which
 * tools the agent is permitted to call. Forcing a tool that the outer gate
 * denies has no effect.
 */

import { ENGRAM_AGENT_ID } from "../../agents/policy/system-agents.js";
import {
  getAgentDefaultTools,
  getDefaultConfig,
  inferPromptConfigRoleHint,
  readPromptConfig,
  writePromptConfig,
} from "../../agents/prompt-config/config.js";
import type { PromptConfig } from "../../agents/prompt-config/config.js";
import { getTool } from "./registry/catalog.js";
import { resolveOcToolAlias } from "./registry/tool-name-alias.js";
import { expandToolset, getToolset, listToolsets } from "./registry/toolsets.js";

type Action = "force" | "hint" | "remove" | "reset";

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}

function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

function dedupeSorted(xs: Iterable<string>): string[] {
  return Array.from(new Set(xs)).toSorted();
}

function resolveTargets(
  params: Record<string, unknown>,
): { names: string[]; label: string; isToolset: boolean } | { error: { code: string; message: string } } {
  const tool = typeof params.tool === "string" ? params.tool.trim() : "";
  const toolset = typeof params.toolset === "string" ? params.toolset.trim() : "";

  if (tool && toolset) {
    return { error: { code: "conflicting_arguments", message: "Pass `tool` or `toolset`, not both." } };
  }
  if (tool) {
    const resolved = resolveOcToolAlias(tool, (candidate) => getTool(candidate) !== undefined) ?? tool;
    return { names: [resolved], label: `tool ${resolved}`, isToolset: false };
  }
  if (toolset) {
    const set = getToolset(toolset);
    if (!set) {
      const available = listToolsets()
        .map((t) => t.id)
        .join(", ");
      return {
        error: { code: "unknown_toolset", message: `Toolset "${toolset}" not defined. Available: ${available}.` },
      };
    }
    return { names: expandToolset(toolset), label: `toolset ${toolset}`, isToolset: true };
  }
  return { error: { code: "missing_argument", message: "Pass `tool` (single name) or `toolset` (group id)." } };
}

export function createToolsManageTool(workspaceDir?: string, agentId?: string) {
  return {
    name: "tools_manage",
    label: "Tools Manage",
    description:
      "Persist a change to your tool visibility config (survives sessions and restarts). The first change starts from your role defaults. Use 'force' for tools you need every turn, 'hint' for tools you want to know about, 'remove' to drop a tool back to discoverable, or 'reset' to clear all overrides. Pass `tool` or `toolset`. For a session-only change use tools_load instead. Read your current config with tools_list.",
    parameters: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["force", "hint", "remove", "reset"],
          description:
            "force = always-loaded schema; hint = name in the table; remove = back to discoverable; reset = clear all overrides.",
        },
        tool: {
          type: "string",
          description:
            "Exact tool name (e.g. 'oc_browser', 'site_admin'). Required for force/hint/remove unless `toolset` is set.",
        },
        toolset: {
          type: "string",
          description:
            "Toolset id from tools_list (e.g. 'job-admin', 'workspace-use'). Required for force/hint/remove unless `tool` is set.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>, ctx?: any) {
      try {
        const ws = ctx?.workspaceDir ?? workspaceDir;
        const aid = ctx?.agentId ?? agentId ?? "";
        if (aid === ENGRAM_AGENT_ID) {
          return err("protected_system_agent", "Engram's target-scoped tool surface is fixed.");
        }
        if (!ws || typeof ws !== "string") {
          return err("no_workspace", "Cannot manage config: no workspace directory available.");
        }

        const action = params.action as Action;
        if (!action || typeof action !== "string") {
          return err("invalid_action", "action must be one of: force, hint, remove, reset");
        }

        const current: PromptConfig =
          (await readPromptConfig(ws)) ?? getDefaultConfig(inferPromptConfigRoleHint({ agentId: aid }));
        const tools = current.tools ?? { forceLoaded: [], hinted: [] };

        // ── reset ────────────────────────────────────────────────────────
        if (action === "reset") {
          if (tools.forceLoaded.length === 0 && tools.hinted.length === 0) {
            return ok({ message: "Already on role defaults. Nothing to reset." });
          }
          const next: PromptConfig = { ...current, tools: { forceLoaded: [], hinted: [] } };
          await writePromptConfig(ws, next);
          return ok({
            action,
            tools: next.tools,
            message: "Cleared persistent overrides. Falls back to role defaults from the next session.",
          });
        }

        // ── force / hint / remove ────────────────────────────────────────
        const targets = resolveTargets(params);
        if ("error" in targets) {
          return err(targets.error.code, targets.error.message);
        }

        const unregistered: string[] = [];
        for (const n of targets.names) {
          if (!getTool(n)) {
            if (!targets.isToolset) {
              return err(
                "not_found",
                `Tool "${n}" is not registered. Find the correct name with context_search (attach: ["tools"]), or pass toolset= for a group.`,
              );
            }
            unregistered.push(n);
          }
        }

        // Empty lists mean "use role defaults". Materialise those effective
        // defaults before the first mutation so adding one tool does not
        // replace the agent's discovery kernel with that single tool.
        const defaults = getAgentDefaultTools(aid);
        const force = new Set(tools.forceLoaded.length > 0 ? tools.forceLoaded : defaults.forceLoaded);
        const hint = new Set(tools.hinted.length > 0 ? tools.hinted : defaults.hinted);

        if (action === "force") {
          for (const n of targets.names) {
            force.add(n);
            hint.delete(n);
          }
        } else if (action === "hint") {
          for (const n of targets.names) {
            hint.add(n);
            force.delete(n);
          }
        } else if (action === "remove") {
          for (const n of targets.names) {
            force.delete(n);
            hint.delete(n);
          }
        }

        const next: PromptConfig = {
          ...current,
          tools: {
            forceLoaded: dedupeSorted(force),
            hinted: dedupeSorted(hint),
          },
        };
        await writePromptConfig(ws, next);

        return ok({
          action,
          target: targets.label,
          applied: targets.names,
          ...(unregistered.length ? { unregistered } : {}),
          tools: next.tools,
          message: `Saved. ${targets.label} -> ${action}. Effective from the next session (current session keeps its existing prompt).`,
        });
      } catch (error) {
        return err("manage_failed", (error as Error).message);
      }
    },
  };
}
