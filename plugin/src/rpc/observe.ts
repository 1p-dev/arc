import * as fs from "fs/promises";
import * as os from "os";
import * as nodePath from "path";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";

import { CAPTURES_DIRNAME, CAPTURE_FILENAME, type CapturedLlmInput } from "../prompt-capture.js";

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
 * The workspaces dir layout we scan:
 *   ~/.openclaw/workspaces/<agentId>/captures/<fileHash>.json    (per-session)
 *   ~/.openclaw/workspaces/<agentId>/.prompt-capture.json         (latest)
 *
 * If an agent's workspace lives elsewhere (per openclaw.json override)
 * this scan won't see it — but the vast majority of installations use
 * the default path. The UI uses this RPC purely for read-only browsing,
 * so a missed capture just means the operator opens that agent directly.
 */

const WORKSPACES_ROOT = nodePath.join(os.homedir(), ".openclaw", "workspaces");

interface SessionSummary {
  agentId: string;
  fileHash: string;        // 32-char hash prefix used as filename
  sessionKey: string | null;
  capturedAt: number;
  provider: string;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  toolCount: number;
  historyCount: number;
  isLatest: boolean;       // true if this file is the agent-level .prompt-capture.json
}

async function safeReadJson<T = any>(path: string): Promise<T | null> {
  try {
    const raw = await fs.readFile(path, "utf-8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function summarise(
  agentId: string,
  fileHash: string,
  isLatest: boolean,
  data: CapturedLlmInput,
): SessionSummary {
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

async function listAgents(): Promise<string[]> {
  try {
    const entries = await fs.readdir(WORKSPACES_ROOT, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

async function scanAgentSessions(agentId: string): Promise<SessionSummary[]> {
  const summaries: SessionSummary[] = [];
  const workspaceDir = nodePath.join(WORKSPACES_ROOT, agentId);

  // Per-session captures under <workspaceDir>/captures/
  const capturesDir = nodePath.join(workspaceDir, CAPTURES_DIRNAME);
  try {
    const files = await fs.readdir(capturesDir);
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      const fileHash = file.replace(/\.json$/, "");
      const data = await safeReadJson<CapturedLlmInput>(nodePath.join(capturesDir, file));
      if (!data || typeof data.capturedAt !== "number") continue;
      summaries.push(summarise(agentId, fileHash, false, data));
    }
  } catch {
    /* no captures dir for this agent — skip silently */
  }

  // Agent-level "latest" capture (separate row tagged isLatest:true)
  const latestPath = nodePath.join(workspaceDir, CAPTURE_FILENAME);
  const latest = await safeReadJson<CapturedLlmInput>(latestPath);
  if (latest && typeof latest.capturedAt === "number") {
    summaries.push(summarise(agentId, "__latest__", true, latest));
  }

  return summaries;
}

export function registerObserveRpcs(api: OpenClawPluginApi): void {
  api.registerGatewayMethod("observe.sessions.list", async ({ params, respond }: any) => {
    try {
      const { limit = 50, offset = 0, agentId: filterAgent } = (params ?? {}) as {
        limit?: number;
        offset?: number;
        agentId?: string;
      };

      const agents = filterAgent ? [filterAgent] : await listAgents();
      const all: SessionSummary[] = [];
      for (const agentId of agents) {
        all.push(...(await scanAgentSessions(agentId)));
      }

      // Newest first. Latest-per-agent rows usually duplicate one of the
      // per-session rows (same capturedAt); ordering is stable enough that
      // the UI can render both and let the operator pick the per-session.
      all.sort((a, b) => b.capturedAt - a.capturedAt);

      const total = all.length;
      const page = all.slice(offset, offset + limit);
      respond(true, { sessions: page, total, limit, offset });
    } catch (err: any) {
      respond(false, { error: "observe_list_failed", message: err?.message ?? String(err) });
    }
  });

  api.registerGatewayMethod("observe.session.get", async ({ params, respond }: any) => {
    try {
      const { agentId, fileHash } = (params ?? {}) as { agentId?: string; fileHash?: string };
      if (!agentId || !fileHash) {
        respond(false, { error: "missing_params", message: "agentId and fileHash required" });
        return;
      }
      const workspaceDir = nodePath.join(WORKSPACES_ROOT, agentId);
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
  });
}
