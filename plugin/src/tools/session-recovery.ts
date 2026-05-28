/**
 * Session-recovery tools (agency-agent/agency-agent#66).
 *
 * !!! TEMPORARY (TEMPORARY-#66-RECOVERY-TOOLS) !!!
 *
 * These three tools (oc_sessions_repoint, oc_sessions_reload,
 * oc_sessions_cache_status) exist for one reason: the v0.2.15 update flow
 * needs the LLM to call the new gateway RPCs sessions.repoint, sessions.reload,
 * and sessions.cache_status, and the bundled OpenClaw `gateway` tool's
 * GATEWAY_ACTIONS enum (in openclaw/src/agents/tools/gateway-tool.ts) is a
 * fixed allowlist that doesn't include them. Driving the same RPCs from
 * a node script via the loopback WebSocket proved unreliable (connection
 * races, auth-challenge edge cases on a freshly-restarted gateway), so we
 * register them as proper plugin tools that share the well-tested
 * LoopbackGatewayClient.
 *
 * When to remove these tools:
 * - Once the v0.2.15 self-clean has propagated across all tenant installs
 *   AND the heal-chat-history skill is the only remaining caller, AND
 *   either:
 *     (a) we extend GATEWAY_ACTIONS in the g1 fork to include sessions.*
 *         mutators (cleanest long-term path), or
 *     (b) we add a `sessions.recovery.*` namespace on the plugin's own RPC
 *         surface and update the skill to call that instead.
 * - Either way, grep for `TEMPORARY-#66-RECOVERY-TOOLS` to find the three
 *   removal sites: this file, the register lines in plugin/index.ts, and
 *   the `export` markers in plugin/src/subagentRuntimeFallback.ts.
 *
 * Authentication: the plugin process is given OPENCLAW_GATEWAY_TOKEN at
 * boot. Using the same loopback pattern as subagentRuntimeFallback keeps
 * the auth path identical and avoids reinventing the device-key dance.
 */

import { connectGatewayClient, type LoopbackGatewayClient } from "../subagentRuntimeFallback.js";

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}

function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

interface SessionsCacheStatusPayload {
  ok?: boolean;
  cache?: {
    size: number;
    maxSize: number;
    hits: number;
    misses: number;
    evictions: number;
    hitRate: number | null;
  };
}

interface SessionsRepointPayload {
  ok?: boolean;
  path?: string;
  key?: string;
  previousSessionId?: string;
  sessionId?: string;
  entry?: Record<string, unknown>;
}

interface SessionsReloadPayload {
  ok?: boolean;
  clearedAt?: number;
  cache?: SessionsCacheStatusPayload["cache"];
}

/**
 * Open a loopback client, run the supplied call, close. Single-shot per
 * tool invocation; if the agent fires several repoint calls in a row
 * each opens its own connection. Acceptable for the cleanup workload
 * (low single-digit calls per session); revisit if this turns into a
 * hot path.
 */
async function withGateway<T>(fn: (client: LoopbackGatewayClient) => Promise<T>): Promise<T> {
  const port = process.env.OPENCLAW_GATEWAY_PORT?.trim() || "18789";
  const url = process.env.OPENCLAW_GATEWAY_URL?.trim() || `ws://127.0.0.1:${port}`;
  const token =
    process.env.OPENCLAW_GATEWAY_TOKEN?.trim() ||
    process.env.FLOWDOWN_AGENT_GATEWAY_TOKEN?.trim();
  if (!token) {
    throw new Error("OPENCLAW_GATEWAY_TOKEN is not set in the plugin environment");
  }
  const client = await connectGatewayClient({ url, token, requestTimeoutMs: 30_000 });
  try {
    return await fn(client);
  } finally {
    client.close();
  }
}

// ---------------------------------------------------------------------------
// oc_sessions_repoint -- TEMPORARY-#66-RECOVERY-TOOLS
// ---------------------------------------------------------------------------

export function createSessionsRepointTool() {
  return {
    name: "oc_sessions_repoint",
    label: "Repoint Session",
    description:
      "Atomically repoint a chat session at a different (or the same) transcript file. Drops the redundant `sessionFile` field if set, clears the in-process binding cache, and broadcasts `sessions.changed` so the UI re-renders. Use to clean up legacy `sessionFile` drift (same sessionId is intentional and idempotent), or to restore a session after manually renaming an archive into place. The gateway refuses if the target JSONL is not on disk; pass `skipExistenceCheck: true` only when the rename literally just happened and the file system may race.",
    parameters: {
      type: "object",
      properties: {
        key: {
          type: "string",
          description: "The sessionKey to repoint (e.g. 'agent:main:cron:abc-...').",
        },
        sessionId: {
          type: "string",
          description:
            "The target JSONL filename UUID (without the .jsonl extension). Pass the same value the entry already has to drop a stale sessionFile field as a side effect.",
        },
        skipExistenceCheck: {
          type: "boolean",
          description:
            "Skip the on-disk existence check for the target JSONL. Use only when an archive was just renamed and the FS may race the call.",
        },
      },
      required: ["key", "sessionId"],
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const key = typeof params.key === "string" ? params.key.trim() : "";
      const sessionId = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
      const skipExistenceCheck = params.skipExistenceCheck === true;
      if (!key) return err("missing_argument", "Pass `key` (the sessionKey to repoint).");
      if (!sessionId)
        return err("missing_argument", "Pass `sessionId` (the target JSONL filename UUID).");
      try {
        const payload = await withGateway((c) =>
          c.request<SessionsRepointPayload>("sessions.repoint", {
            key,
            sessionId,
            ...(skipExistenceCheck ? { skipExistenceCheck: true } : {}),
          }),
        );
        return ok({
          key: payload?.key ?? key,
          previousSessionId: payload?.previousSessionId,
          sessionId: payload?.sessionId ?? sessionId,
          sessionFileDropped: payload?.entry
            ? (payload.entry as { sessionFile?: unknown }).sessionFile === undefined
            : undefined,
        });
      } catch (e) {
        return err("gateway_error", e instanceof Error ? e.message : String(e));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// oc_sessions_reload -- TEMPORARY-#66-RECOVERY-TOOLS
// ---------------------------------------------------------------------------

export function createSessionsReloadTool() {
  return {
    name: "oc_sessions_reload",
    label: "Reload Session Cache",
    description:
      "Clear the in-process binding cache that maps transcript paths to session keys. Use after a manual edit to sessions.json or when a chat appears to be reading the wrong transcript file. SIGUSR1 does not clear this cache; this tool is what does. Returns the post-clear cache shape so you can confirm size dropped to zero.",
    parameters: {
      type: "object",
      properties: {},
    },
    async execute(_id: string, _params: Record<string, unknown>) {
      try {
        const payload = await withGateway((c) =>
          c.request<SessionsReloadPayload>("sessions.reload", {}),
        );
        return ok({ clearedAt: payload?.clearedAt, cache: payload?.cache });
      } catch (e) {
        return err("gateway_error", e instanceof Error ? e.message : String(e));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// oc_sessions_delete -- TEMPORARY-#66-RECOVERY-TOOLS
// ---------------------------------------------------------------------------

export function createSessionsDeleteTool() {
  return {
    name: "oc_sessions_delete",
    label: "Delete Session (atomic)",
    description:
      "Atomically mark a session as deleted across both sessions.json and session_index. Sets `deletedAt`, hides the chat from the UI sidebar, and leaves the transcript JSONL untouched on disk. Use for Class 2 cleanup (chats whose transcript is missing) when the operator has said to tidy them out of the sidebar. NEVER edit sessions.json or session_index by hand for this purpose -- raw edits race the gateway's live writes and corrupt unrelated active sessions. Pass `deleteTranscript: true` to also archive the JSONL (rare; not for Class 2 cleanup).",
    parameters: {
      type: "object",
      properties: {
        key: {
          type: "string",
          description: "The sessionKey to mark deleted.",
        },
        deleteTranscript: {
          type: "boolean",
          description:
            "Also archive the JSONL on disk (renames it to <sessionId>.jsonl.deleted.<ts>). Default false; the entry just gets a `deletedAt` marker which is reversible.",
        },
      },
      required: ["key"],
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const key = typeof params.key === "string" ? params.key.trim() : "";
      const deleteTranscript = params.deleteTranscript === true;
      if (!key) return err("missing_argument", "Pass `key` (the sessionKey to delete).");
      try {
        const payload = await withGateway((c) =>
          c.request<{ ok?: boolean; key?: string }>("sessions.delete", {
            key,
            ...(deleteTranscript ? { deleteTranscript: true } : {}),
          }),
        );
        return ok({ key: payload?.key ?? key, deleteTranscript });
      } catch (e) {
        return err("gateway_error", e instanceof Error ? e.message : String(e));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// oc_sessions_cache_status -- TEMPORARY-#66-RECOVERY-TOOLS
// ---------------------------------------------------------------------------

export function createSessionsCacheStatusTool() {
  return {
    name: "oc_sessions_cache_status",
    label: "Session Cache Status",
    description:
      "Read-only inspection of the in-process binding cache. Returns size, maxSize, hits, misses, evictions, and hit rate. Use to spot a cache that's running hot (low hit rate = lots of churn) or filling up (evictions > 0 means we've hit the cap and started rolling).",
    parameters: {
      type: "object",
      properties: {},
    },
    async execute(_id: string, _params: Record<string, unknown>) {
      try {
        const payload = await withGateway((c) =>
          c.request<SessionsCacheStatusPayload>("sessions.cache_status", {}),
        );
        return ok({ cache: payload?.cache });
      } catch (e) {
        return err("gateway_error", e instanceof Error ? e.message : String(e));
      }
    },
  };
}
