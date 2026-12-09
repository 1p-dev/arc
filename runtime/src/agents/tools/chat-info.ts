/**
 * chat_info -- let an agent see the IDENTITY of the chat/session it is running
 * in: durable identity, catalogue state, and bounded transcript statistics.
 *
 * This is the gap whoami does not fill. whoami reports the runtime *model +
 * account* identity; chat_info reports *which chat this is*. The session id in
 * particular is not visible to the agent any other way -- it is assigned by the
 * runtime and lives in the session store, not in the transcript the agent sees.
 *
 * All metadata reads are point lookups. Transcript statistics use the runtime's
 * byte-offset index, whose stale-index fallback streams in fixed chunks.
 */

import { sessionIndexGet } from "../../chat-catalog/session-index.js";
import { getSessionTranscriptStatsAsync, type SessionTranscriptStats } from "../../gateway/chat-history-index.js";
import {
  loadSessionMetaPoint,
  parseAgentIdFromKey,
  resolveSessionFile,
  type SessionMeta,
} from "../../sessions/session-files.js";
import { leadKeyOf } from "../../sessions/session-lineage.js";

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}
function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

function isoTimestamp(value: unknown): string | null {
  if (typeof value === "string" && value.trim() && Number.isFinite(Date.parse(value))) {
    return new Date(value).toISOString();
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  return null;
}

function nonNegativeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function createChatInfoTool(registrationCtx?: { sessionKey?: string }) {
  const registrationSessionKey = typeof registrationCtx?.sessionKey === "string" ? registrationCtx.sessionKey : "";
  return {
    name: "chat_info",
    label: "Current chat info",
    description:
      "Identify the CURRENT chat/session this agent is running in. Returns its session key and id, title, project and pin/archive state, channel metadata, timestamps, message and compaction counts, and transcript size. Use when filing a bug report or pointing someone to this exact chat. For the model and account, use whoami. No params.",
    parameters: { type: "object", properties: {} },
    async execute(_id: string, _params: Record<string, unknown>, ctx?: any) {
      try {
        const sessionKey = (typeof ctx?.sessionKey === "string" && ctx.sessionKey) || registrationSessionKey;
        if (!sessionKey) {
          return err(
            "no_session_key",
            "No session key is available in this context, so this chat cannot be identified.",
          );
        }

        let indexed: ReturnType<typeof sessionIndexGet> = null;
        try {
          indexed = sessionIndexGet(sessionKey);
        } catch {
          // The catalogue is disposable; identity must still be returned.
        }
        const agentId = parseAgentIdFromKey(sessionKey) ?? indexed?.agentId ?? null;
        let meta: SessionMeta | undefined;
        try {
          meta = loadSessionMetaPoint(sessionKey, agentId ?? undefined);
        } catch {
          // The known session key remains a valid chat pointer.
        }
        const sessionId = meta?.sessionId || null;

        let transcriptStats: SessionTranscriptStats | null = null;
        if (sessionId) {
          const transcriptMeta: SessionMeta = meta ?? {
            sessionId,
            updatedAt: 0,
          };
          try {
            const transcriptPath = await resolveSessionFile(transcriptMeta, sessionKey);
            if (transcriptPath) {
              transcriptStats = await getSessionTranscriptStatsAsync({
                sessionId,
                transcriptPath,
                sessionKey,
                // The entry is the version's authority, not the transcript header.
                ...(typeof meta?.playerOneSessionVersion === "number"
                  ? { playerOneSessionVersion: meta.playerOneSessionVersion }
                  : {}),
              });
            }
          } catch {
            // Transcript metrics are useful but cannot hide the chat identity.
          }
        }

        const title = meta?.title !== undefined ? meta.title : (indexed?.title ?? null);
        const titleSource = meta?.titleSource !== undefined ? meta.titleSource : (indexed?.titleSource ?? null);
        const compactionCount = nonNegativeInteger(meta?.compactionCount) ?? transcriptStats?.compactionCount ?? null;

        return ok({
          sessionKey,
          // The durable id a developer hands to debug_session_read / the session
          // viewer to open this exact conversation.
          sessionId,
          agentId,
          title,
          titleSource,
          projectId: indexed?.projectId ?? null,
          isPinned: indexed?.isPinned ?? null,
          pinLabel: indexed?.pinLabel ?? null,
          isArchived: indexed?.isArchived ?? null,
          kind: indexed?.kind ?? null,
          channel: meta?.channel ?? null, // webchat | telegram | whatsapp | ...
          label: meta?.label ?? null,
          displayName: meta?.displayName ?? null,
          subject: meta?.subject ?? null,
          // The session above this one now (`leadKeyOf`), under its old name.
          parentSessionKey: leadKeyOf({
            reportsTo: meta?.reportsTo,
            spawnedBy: meta?.spawnedBy,
            parentSessionKey: meta?.parentSessionKey,
          }),
          spawnDepth: nonNegativeInteger(meta?.spawnDepth),
          messageCount: transcriptStats?.messageCount ?? indexed?.messageCount ?? null,
          compactionCount,
          transcriptItemCount: transcriptStats?.itemCount ?? null,
          transcriptBytes: transcriptStats?.transcriptBytes ?? null,
          createdAt: isoTimestamp(indexed?.createdAt),
          updatedAt: isoTimestamp(meta?.updatedAt) ?? isoTimestamp(indexed?.updatedAt),
          lastTextAt: isoTimestamp(indexed?.lastTextAt),
          note:
            "Identity of this chat. Use the web-ui-pages skill to link the returned sessionKey; " +
            "your public URL is already in context. Use whoami for the model and account.",
        });
      } catch (e) {
        return err("chat_info_failed", e instanceof Error ? e.message : String(e));
      }
    },
  };
}
