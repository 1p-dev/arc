import * as fs from "fs/promises";
import * as nodePath from "path";
import {
  PROMPT_CAPTURE_DISABLED_REASON,
  PROMPT_CAPTURE_LATEST_FILENAME,
  type CapturedLlmInput,
  isPromptCaptureEnabled,
  promptCaptureDir,
} from "../../agents/prompt-config/capture.js";
import { CONTACT_FAILURE_TEXT } from "../../canon/contact-failure.js";
import { resolvePlayerOneAgentsDir } from "../../canon/paths.js";
import { hasModelWalkErrorText } from "../../sessions/owner-failure-redaction.js";
import { isOwnerVisibilityClient } from "../owner-failure-visibility.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * observe.* — trace viewer over the prompt-capture data.
 *
 * Both methods are a debug surface behind `diagnostics.promptCapture`, which is
 * off by default (operator, 2026-09-14): with the switch off nothing is being
 * written, so they refuse with `prompt_capture_disabled` rather than report an
 * empty instance, and the UI drops the Observe page from its navigation and its
 * routes entirely.
 *
 * Captures live under the agent's own STATE directory
 * (`<stateDir>/agents/<agentId>/prompt-capture/`, see
 * `agents/prompt-config/capture.ts`), beside `model-copy/`. They used to live at
 * the agent's WORKSPACE root, where Fold indexed them and cloud sync uploaded
 * them; that is why these handlers no longer walk the workspace roster.
 *
 *   - observe.sessions.list({ limit?, offset?, agentId? }) — paginated session
 *     list across every agent, sorted by capturedAt desc. Metadata only
 *     (model, provider, tokens, capturedAt); full prompts on demand.
 *   - observe.session.get({ agentId, fileHash }) — the full CapturedLlmInput
 *     for one capture file. The fileHash is the 32-char SHA-256 prefix already
 *     used as the on-disk filename, or `__latest__` for the agent-level copy.
 *
 * Moved from the plugin in plugin-migration chunk 14 (`src/rpc/observe.ts`);
 * both methods keep their WRITE scope (`method-scopes.ts`).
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
  isLatest: boolean; // true if this file is the agent-level latest.json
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

/**
 * An agent id is a directory name here, and it arrives from the wire, so it is
 * checked before it is joined: no separators, no `..`, nothing but the
 * characters an agent id is made of.
 */
function usableAgentId(agentId: string): boolean {
  return /^[A-Za-z0-9._-]{1,128}$/.test(agentId) && agentId !== "." && agentId !== "..";
}

function capturedAgentId(data: CapturedLlmInput, fallbackAgentId: string): string {
  const match = /^agent:([^:]+):/.exec(data.sessionKey ?? "");
  return match?.[1] || fallbackAgentId;
}

/**
 * Every agent that has a state directory. One directory per agent id, created
 * by the runtime itself, so this is the roster without a config read: an agent
 * that has never run has nothing to observe anyway.
 */
async function listCaptureAgents(): Promise<string[]> {
  try {
    const entries = await fs.readdir(resolvePlayerOneAgentsDir(), {
      withFileTypes: true,
    });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

async function scanAgentSessions(fallbackAgentId: string): Promise<SessionSummary[]> {
  const summaries: SessionSummary[] = [];
  const dir = promptCaptureDir(fallbackAgentId);

  let files: string[];
  try {
    files = await fs.readdir(dir);
  } catch {
    return summaries; // no captures for this agent
  }

  for (const file of files) {
    // Only the two names the writer produces. Anything else in the directory
    // belongs to somebody else and is not this page's to read.
    const isLatest = file === PROMPT_CAPTURE_LATEST_FILENAME;
    if (!isLatest && !/^[0-9a-f]{32}\.json$/.test(file)) {
      continue;
    }
    const data = await safeReadJson<CapturedLlmInput>(nodePath.join(dir, file));
    if (!data || typeof data.capturedAt !== "number") {
      continue;
    }
    const fileHash = isLatest ? "__latest__" : file.replace(/\.json$/, "");
    summaries.push(summarise(capturedAgentId(data, fallbackAgentId), fileHash, isLatest, data));
  }

  return summaries;
}

export const observeHandlers: GatewayRequestHandlers = {
  // One boolean, for the UI to decide whether to show the Observe entries.
  // Until 2026-09-15 the UI read it out of `config.get`, which ships the whole
  // config file (129 KB on a busy install) on every app load and every
  // config.changed broadcast, for one flag.
  "observe.enabled": ({ respond }) => {
    respond(true, { enabled: isPromptCaptureEnabled() }, undefined);
  },
  "observe.sessions.list": async ({ params, respond }) => {
    try {
      if (!isPromptCaptureEnabled()) {
        respond(false, {
          error: "prompt_capture_disabled",
          message: PROMPT_CAPTURE_DISABLED_REASON,
        });
        return;
      }
      const {
        limit = 50,
        offset = 0,
        agentId: filterAgent,
      } = (params ?? {}) as {
        limit?: number;
        offset?: number;
        agentId?: string;
      };

      if (filterAgent !== undefined && !usableAgentId(filterAgent)) {
        respond(false, {
          error: "invalid_agent_id",
          message: "agentId is not an agent id",
        });
        return;
      }
      const agentIds = filterAgent ? [filterAgent] : await listCaptureAgents();
      const all: SessionSummary[] = [];
      for (const agentId of agentIds) {
        all.push(...(await scanAgentSessions(agentId)));
      }

      const visible = filterAgent ? all.filter((summary) => summary.agentId === filterAgent) : all;

      // Newest first. The latest-per-agent row usually duplicates one of the
      // per-session rows (same capturedAt); ordering is stable enough that
      // the UI can render both and let the operator pick the per-session.
      visible.sort((a, b) => b.capturedAt - a.capturedAt);

      const total = visible.length;
      const page = visible.slice(offset, offset + limit);
      respond(true, { sessions: page, total, limit, offset });
    } catch (err: any) {
      respond(false, {
        error: "observe_list_failed",
        message: err?.message ?? String(err),
      });
    }
  },

  "observe.session.get": async ({ params, respond, client }) => {
    try {
      if (!isPromptCaptureEnabled()) {
        respond(false, {
          error: "prompt_capture_disabled",
          message: PROMPT_CAPTURE_DISABLED_REASON,
        });
        return;
      }
      const { agentId, fileHash } = (params ?? {}) as {
        agentId?: string;
        fileHash?: string;
      };
      if (!agentId || !fileHash) {
        respond(false, {
          error: "missing_params",
          message: "agentId and fileHash required",
        });
        return;
      }
      // Only the two shapes this feature writes are openable: the agent-level
      // latest, or a 32-hex session hash. A path from the wire never reaches
      // `join` unchecked.
      if (!usableAgentId(agentId)) {
        respond(false, {
          error: "invalid_agent_id",
          message: "agentId is not an agent id",
        });
        return;
      }
      if (fileHash !== "__latest__" && !/^[0-9a-f]{32}$/.test(fileHash)) {
        respond(false, {
          error: "not_found",
          message: `no capture for ${agentId}/${fileHash}`,
        });
        return;
      }
      const path = nodePath.join(
        promptCaptureDir(agentId),
        fileHash === "__latest__" ? PROMPT_CAPTURE_LATEST_FILENAME : `${fileHash}.json`,
      );
      const data = await safeReadJson<CapturedLlmInput>(path);
      if (!data) {
        respond(false, {
          error: "not_found",
          message: `no capture for ${agentId}/${fileHash}`,
        });
        return;
      }
      const visibleCapture =
        !isOwnerVisibilityClient(client) && hasModelWalkErrorText(data.userPrompt)
          ? { ...data, userPrompt: CONTACT_FAILURE_TEXT }
          : data;
      respond(true, { capture: visibleCapture, agentId, fileHash });
    } catch (err: any) {
      respond(false, {
        error: "observe_get_failed",
        message: err?.message ?? String(err),
      });
    }
  },
};
