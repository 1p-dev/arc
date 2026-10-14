/**
 * Coordinator spawn guard -- strips `mode` and `thread` params from
 * `sessions_spawn` / `oc_sessions_spawn` calls made by coordinator agents.
 *
 * Why: coordinator LLMs occasionally hallucinate `thread: true` and
 * `mode: "session"` on task-worker spawns despite prompt guidance against
 * it. Those flags require a channel plugin with the `subagent_spawning`
 * hook registered and are only meaningful for human-facing chat thread
 * binding (Discord). Task-worker spawns must be one-shot (`mode: "run"`,
 * the default).
 *
 * This is a hard fence in addition to the prompt-level guidance. The LLM's
 * params are sanitised before the tool executes, so hallucinations cannot
 * break spawning.
 *
 * Scope: only coordinator agents (`isCoordinatorAgent(ctx.agentId)`). All
 * other callers are untouched so legitimate Discord thread binding still
 * works.
 */

import { isCoordinatorAgent } from "../../agents/tools/registry/tool-schemas.js";

const SPAWN_TOOLS: ReadonlySet<string> = new Set(["oc_sessions_spawn", "sessions_spawn"]);

export function registerCoordinatorSpawnGuard(api: {
  on: (event: string, handler: (event: any, ctx: any) => any) => void;
  logger?: { info?: (msg: string) => void };
}): void {
  api.on("before_tool_call", (event: any, ctx: any) => {
    const toolName: string = ctx?.toolName ?? event?.toolName ?? "";
    if (!SPAWN_TOOLS.has(toolName)) {
      return;
    }

    const agentId: string = ctx?.agentId ?? "";
    if (!isCoordinatorAgent(agentId)) {
      return;
    }

    const params = event?.params;
    if (!params || typeof params !== "object") {
      return;
    }

    const stripped: Record<string, unknown> = { ...params };
    const removed: string[] = [];
    if ("mode" in stripped) {
      delete stripped.mode;
      removed.push("mode");
    }
    if ("thread" in stripped) {
      delete stripped.thread;
      removed.push("thread");
    }
    if (removed.length === 0) {
      return;
    }

    api.logger?.info?.(`coordinator-spawn-guard: stripped [${removed.join(", ")}] from ${toolName} call by ${agentId}`);
    return { params: stripped };
  });
}
