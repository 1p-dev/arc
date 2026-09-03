import * as fs from "fs/promises";
import * as nodePath from "path";
import { CAPTURES_DIRNAME, CAPTURE_FILENAME, type CapturedLlmInput } from "../../agents/prompt-config/capture.js";
import { listConfiguredAgentWorkspaces, resolveAgentWorkspaceDir } from "../../agents/registry/agent-workspace.js";
import { resolveEasyWorkspacesDir } from "../../canon/paths.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * observe.* — trace viewer surface over our existing prompt-capture data.
 *
 * Every LLM input/output is already captured to disk by `hooks/llm-capture.ts`
 * — one file per session under `<agentWorkspaceDir>/captures/<hash>.json`,
 * plus a "latest" view at `<agentWorkspaceDir>/.prompt-capture.json`. The
 * data has been there all along; we just never built a UI to browse it.
 *
 * Two RPCs power the new `/observe` page:
 *   - observe.sessions.list({ limit?, offset? }) — paginated session list
 *     across every agent, sorted by capturedAt desc. Returns metadata
 *     only (model, provider, tokens, capturedAt) — full prompts on demand.
 *   - observe.session.get({ agentId, fileHash }) — full CapturedLlmInput
 *     for one specific session capture file. The fileHash is the 32-char
 *     SHA-256 prefix already used as the on-disk filename.
 *
 * Agent registrations provide the workspace paths. Shared workspaces are
 * scanned once, and the session key attributes each capture to its agent.
 * Directory enumeration remains only as a recovery fallback when the
 * registration roster cannot be read.
 *
 * Moved from the plugin in plugin-migration chunk 14 (`src/rpc/observe.ts`);
 * the bodies are the plugin's, and both methods keep their WRITE scope
 * (`method-scopes.ts`). The capture constants, the workspace roster and the
 * workspaces root are direct imports now -- the plugin reached them through
 * `easy-prompt-capture`, `easy-agent-workspace` and `easy-paths`. The last of
 * those exposed `getWorkspacesDir`, a const arrow wrapping
 * `resolveEasyWorkspacesDir`; the canon resolver is called directly here.
 */

interface SessionSummary {
  agentId: string;
  fileHash: string; // 32-char hash prefix used as filename
  sessionKey: string | null;
  capturedAt: number;
  provider: string;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  toolCount: number;
  historyCount: number;
  isLatest: boolean; // true if this file is the agent-level .prompt-capture.json
}

async function safeReadJson<T = any>(path: string): Promise<T | null> {
  try {
    const raw = await fs.readFile(path, "utf-8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function summarise(agentId: string, fileHash: string, isLatest: boolean, data: CapturedLlmInput): SessionSummary {
  return {
    agentId,
    fileHash,
    sessionKey: data.sessionKey ?? null,
    capturedAt: data.capturedAt,
    provider: data.provider,
    model: data.model,
    inputTokens: data.inputTokens ?? null,
    outputTokens: data.outputTokens ?? null,
    toolCount: Array.isArray(data.tools) ? data.tools.length : 0,
    historyCount: data.historyCount,
    isLatest,
  };
}

function capturedAgentId(data: CapturedLlmInput, fallbackAgentId: string): string {
  const match = /^agent:([^:]+):/.exec(data.sessionKey ?? "");
  return match?.[1] || fallbackAgentId;
}

async function listAgentWorkspaces(): Promise<Array<{ agentId: string; workspaceDir: string }>> {
  const configured = await listConfiguredAgentWorkspaces();
  if (configured.length > 0) {
    return configured;
  }

  const workspacesRoot = resolveEasyWorkspacesDir();
  try {
    const entries = await fs.readdir(workspacesRoot, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => ({
        agentId: entry.name,
        workspaceDir: nodePath.join(workspacesRoot, entry.name),
      }));
  } catch {
    return [];
  }
}

async function scanAgentSessions(fallbackAgentId: string, workspaceDir: string): Promise<SessionSummary[]> {
  const summaries: SessionSummary[] = [];

  // Per-session captures under <workspaceDir>/captures/
  const capturesDir = nodePath.join(workspaceDir, CAPTURES_DIRNAME);
  try {
    const files = await fs.readdir(capturesDir);
    for (const file of files) {
      if (!file.endsWith(".json")) {
        continue;
      }
      const fileHash = file.replace(/\.json$/, "");
      const data = await safeReadJson<CapturedLlmInput>(nodePath.join(capturesDir, file));
      if (!data || typeof data.capturedAt !== "number") {
        continue;
      }
      summaries.push(summarise(capturedAgentId(data, fallbackAgentId), fileHash, false, data));
    }
  } catch {
    /* no captures dir for this agent — skip silently */
  }

  // Agent-level "latest" capture (separate row tagged isLatest:true)
  const latestPath = nodePath.join(workspaceDir, CAPTURE_FILENAME);
  const latest = await safeReadJson<CapturedLlmInput>(latestPath);
  if (latest && typeof latest.capturedAt === "number") {
    summaries.push(summarise(capturedAgentId(latest, fallbackAgentId), "__latest__", true, latest));
  }

  return summaries;
}

export const observeHandlers: GatewayRequestHandlers = {
  "observe.sessions.list": async ({ params, respond }) => {
    try {
      const {
        limit = 50,
        offset = 0,
        agentId: filterAgent,
      } = (params ?? {}) as {
        limit?: number;
        offset?: number;
        agentId?: string;
      };

      const workspaces = filterAgent
        ? [{ agentId: filterAgent, workspaceDir: await resolveAgentWorkspaceDir(filterAgent) }]
        : await listAgentWorkspaces();
      const uniqueWorkspaces = new Map<string, { agentId: string; workspaceDir: string }>();
      for (const workspace of workspaces) {
        const key = nodePath.resolve(workspace.workspaceDir);
        if (!uniqueWorkspaces.has(key)) {
          uniqueWorkspaces.set(key, workspace);
        }
      }
      const all: SessionSummary[] = [];
      for (const workspace of uniqueWorkspaces.values()) {
        all.push(...(await scanAgentSessions(workspace.agentId, workspace.workspaceDir)));
      }

      const visible = filterAgent ? all.filter((summary) => summary.agentId === filterAgent) : all;

      // Newest first. Latest-per-agent rows usually duplicate one of the
      // per-session rows (same capturedAt); ordering is stable enough that
      // the UI can render both and let the operator pick the per-session.
      visible.sort((a, b) => b.capturedAt - a.capturedAt);

      const total = visible.length;
      const page = visible.slice(offset, offset + limit);
      respond(true, { sessions: page, total, limit, offset });
    } catch (err: any) {
      respond(false, { error: "observe_list_failed", message: err?.message ?? String(err) });
    }
  },

  "observe.session.get": async ({ params, respond }) => {
    try {
      const { agentId, fileHash } = (params ?? {}) as { agentId?: string; fileHash?: string };
      if (!agentId || !fileHash) {
        respond(false, { error: "missing_params", message: "agentId and fileHash required" });
        return;
      }
      const workspaceDir = await resolveAgentWorkspaceDir(agentId);
      const path =
        fileHash === "__latest__"
          ? nodePath.join(workspaceDir, CAPTURE_FILENAME)
          : nodePath.join(workspaceDir, CAPTURES_DIRNAME, `${fileHash}.json`);
      const data = await safeReadJson<CapturedLlmInput>(path);
      if (!data) {
        respond(false, { error: "not_found", message: `no capture for ${agentId}/${fileHash}` });
        return;
      }
      respond(true, { capture: data, agentId, fileHash });
    } catch (err: any) {
      respond(false, { error: "observe_get_failed", message: err?.message ?? String(err) });
    }
  },
};
