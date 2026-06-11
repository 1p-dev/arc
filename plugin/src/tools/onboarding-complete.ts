/**
 * Tool: onboarding_complete
 *
 * Deletes ONBOARDING.md from the calling agent's workspace. Sandboxed and
 * support agents can't write to their own workspace via generic file tools,
 * so this gives them a safe, scoped way to dismiss the onboarding file once
 * they've read it.
 */

import { composeAgentsIntoConfig } from "../config-write.js";
import * as fs from "fs/promises";
import * as path from "path";
import { getConfigPath, getWorkspacesDir } from "../openclaw-paths.js";

function resolveWorkspace(agentId: string, config: Record<string, any>): string | null {
  const list = config?.agents?.list;
  if (!Array.isArray(list)) return null;
  const agent = list.find((a: any) => a.id === agentId);
  if (!agent) return null;
  return typeof agent.workspace === "string"
    ? agent.workspace
    : path.join(getWorkspacesDir(), agentId);
}

export function createOnboardingCompleteTool(agentId: string) {
  return {
    name: "onboarding_complete",
    label: "Complete Onboarding",
    description:
      "Mark onboarding as done by deleting ONBOARDING.md from your workspace. Call this after you have read and understood the onboarding file.",
    parameters: {
      type: "object",
      properties: {},
    } as const,
    async execute() {
      if (!agentId) {
        return { content: [{ type: "text", text: JSON.stringify({ error: "no_agent_id" }) }] };
      }

      let config: Record<string, any>;
      try {
        config = composeAgentsIntoConfig(
          JSON.parse(await fs.readFile(getConfigPath(), "utf-8")),
        );
      } catch {
        return { content: [{ type: "text", text: JSON.stringify({ error: "config_not_found" }) }] };
      }

      const workspace = resolveWorkspace(agentId, config);
      if (!workspace) {
        return { content: [{ type: "text", text: JSON.stringify({ error: "agent_not_found", agentId }) }] };
      }

      const onboardingPath = path.join(workspace, "ONBOARDING.md");

      try {
        await fs.unlink(onboardingPath);
        return {
          content: [{ type: "text", text: JSON.stringify({ ok: true, deleted: "ONBOARDING.md", agentId }) }],
        };
      } catch (err: any) {
        if (err.code === "ENOENT") {
          return {
            content: [{ type: "text", text: JSON.stringify({ ok: true, message: "ONBOARDING.md already absent", agentId }) }],
          };
        }
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "delete_failed", message: err.message }) }],
        };
      }
    },
  };
}
