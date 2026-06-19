import fs from "node:fs";
import path from "node:path";
import { listAgentIds, resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import {
  DEFAULT_EXAMPLE_PROMPT_LIMIT,
  DEFAULT_EXAMPLE_PROMPTS_FILENAME,
  EXAMPLE_PROMPTS_FILENAME,
  pickExamplePrompts,
  resolveExamplePrompts,
} from "../../agents/example-prompts.js";
import { loadConfig } from "../../config/config.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import type { GatewayRequestHandlers } from "./types.js";

const MAIN_AGENT_ID = "main";
const MAX_LIMIT = 50;

function readTextSafe(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, "utf-8");
  } catch {
    return undefined;
  }
}

/**
 * `agent.examplePrompts` -- supply the homepage prompt rotator with a batch of
 * example prompts for an agent. The gateway owns the "where to get them" logic
 * (the agent's own `example-prompts.md`, falling back to main's
 * `default-example-prompts.md`, then a builtin set); the UI just rotates
 * through whatever it gets. An unknown/blank agent id resolves to main so the
 * box always has something to show.
 */
export const examplePromptsHandlers: GatewayRequestHandlers = {
  "agent.examplePrompts": ({ params, respond }) => {
    const cfg = loadConfig();
    const known = listAgentIds(cfg);
    const requested =
      typeof params?.agentId === "string" ? normalizeAgentId(params.agentId.trim()) : "";
    const agentId = requested && known.includes(requested) ? requested : MAIN_AGENT_ID;

    const limitRaw =
      typeof params?.limit === "number" && Number.isFinite(params.limit)
        ? Math.floor(params.limit)
        : DEFAULT_EXAMPLE_PROMPT_LIMIT;
    const limit = Math.min(Math.max(1, limitRaw), MAX_LIMIT);

    const agentDir = resolveAgentWorkspaceDir(cfg, agentId);
    const mainDir = resolveAgentWorkspaceDir(cfg, MAIN_AGENT_ID);

    const { prompts, source } = resolveExamplePrompts({
      readText: readTextSafe,
      agentPromptsPath: path.join(agentDir, EXAMPLE_PROMPTS_FILENAME),
      defaultPromptsPath: path.join(mainDir, DEFAULT_EXAMPLE_PROMPTS_FILENAME),
    });

    respond(true, { agentId, source, prompts: pickExamplePrompts(prompts, limit) }, undefined);
  },
};
