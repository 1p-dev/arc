import * as fs from "fs/promises";
import { resolveEasyConfigPath } from "../../canon/paths.js";
import { composeAgentsIntoConfig } from "../../config/mutate.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { registerCoreCommand } from "../../plugins/core-registrations.js";

/**
 * The hidden `/trace` slash command (plugin-migration chunk 23; verbatim from
 * `plugin/src/register/trace-command.ts`). Operator types `/trace` (or
 * `/trace <jobId>`) in any chat; the handler provisions the `debugger` agent
 * on demand, then returns a hint pointing at the debug tools
 * (`debug_session_list`, `debug_session_read`, `debug_job_trace`).
 *
 * Named "trace" because "debug" is a reserved EasyClaw built-in command.
 *
 * REGISTRY INVERSION, like the core hooks: nothing in `core-registrations.ts`
 * names this module -- the gateway boot imports it for its side effect
 * (`server.impl.ts`), and the loader replays the core command list after
 * every activating build. The debugger provision stays a dynamic import so
 * this module's static cone stays out of the command table's graph.
 */

const log = createSubsystemLogger("trace-command");

registerCoreCommand({
  name: "trace",
  description: "Launch the session debugger agent for inspecting job execution and token usage.",
  acceptsArgs: true,
  requireAuth: true,
  handler: async (ctx: any) => {
    // Ensure the debugger agent exists
    const configPath = resolveEasyConfigPath();
    let config: any;
    try {
      config = composeAgentsIntoConfig(JSON.parse(await fs.readFile(configPath, "utf-8")));
    } catch {
      return { text: "Could not read openclaw.json. Is the gateway running?" };
    }

    const existing = (config?.agents?.list ?? []).find((a: any) => a.id === "debugger");
    if (!existing) {
      // Provision the debugger agent on first use
      try {
        const { ensureDebuggerAgent } = await import("./provision.js");
        await ensureDebuggerAgent(log);
      } catch (err: any) {
        return { text: `Failed to provision debugger agent: ${err.message}` };
      }
    }

    const jobHint = ctx.args?.trim()
      ? `\n\nStart with: debug_job_trace(jobId: "${ctx.args.trim()}")`
      : "";

    return {
      text: `🔍 **Debug Agent Ready**\n\nStart a chat with the **debugger** agent to inspect sessions, trace job execution, and analyse token usage.\n\nAvailable tools (on all agents):\n- \`debug_session_list\` -- find sessions by agent, label, or recency\n- \`debug_session_read\` -- read full transcripts with system prompts and token breakdown\n- \`debug_job_trace\` -- trace a complete job across all agent sessions${jobHint}`,
    };
  },
});
