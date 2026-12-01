import type { CompactionSettingsRead } from "../../agents/compaction-settings-read.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { readIdleCompactionChecks } from "../idle-compaction-running.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { readSessionCompactionSettings } from "../session-compaction-read.js";
import { loadSessionEntry } from "../session-utils.js";
import { resolveSessionStoreAgentId } from "../session-utils.lookup.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * `sessions.compaction.get`: a session's compaction settings and what they
 * come to, in one read
 * (private-repo/1p/plans/session-compaction-strategies/sections/08-the-session-modal.md#the-compaction-tab).
 * The chat settings modal's compaction tab shows it, and the agent's tool is
 * to read the same. `sessions.patch { compaction }` is the writer.
 */

const log = createSubsystemLogger("gateway/sessions-compaction");

const PARAM_FIELDS = new Set(["key"]);

export type SessionsCompactionGetAnswer = { ok: true; key: string; sessionId?: string } & CompactionSettingsRead;

export const sessionsCompactionHandlers: GatewayRequestHandlers = {
  "sessions.compaction.get": ({ params, respond }) => {
    const unexpected = Object.keys(params).find((field) => !PARAM_FIELDS.has(field));
    const requestedKey = typeof params.key === "string" ? params.key.trim() : "";
    if (unexpected || !requestedKey) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          unexpected
            ? `invalid sessions.compaction.get params: unexpected field ${unexpected}`
            : "key must be a non-empty string",
        ),
      );
      return;
    }
    try {
      const { cfg, entry, canonicalKey, legacyKey } = loadSessionEntry(requestedKey);
      const agentId = resolveSessionStoreAgentId(cfg, canonicalKey);
      const read = readSessionCompactionSettings({ cfg, sessionKey: canonicalKey, entry, agentId });
      const runtimeChecks = readIdleCompactionChecks(legacyKey ? [canonicalKey, legacyKey] : [canonicalKey]);
      const persistedFailure =
        !runtimeChecks.lastCheck &&
        entry?.idleCompactionFailure &&
        entry.lastTurn?.request.startedAt === entry.idleCompactionFailure.lastRequestStartedAt
          ? {
              lastCheck: {
                at: entry.idleCompactionFailure.at,
                outcome: "skipped" as const,
                reason: entry.idleCompactionFailure.reason,
              },
            }
          : {};
      const answer: SessionsCompactionGetAnswer = {
        ok: true,
        key: canonicalKey,
        ...(entry?.sessionId ? { sessionId: entry.sessionId } : {}),
        ...read,
        // The idle timer's next and last check, falling back to a persisted failure across restarts.
        idle: { ...read.idle, ...persistedFailure, ...runtimeChecks },
      };
      respond(true, answer);
    } catch (error) {
      log.warn(`evt=sessions_compaction_get_failed error=${error instanceof Error ? error.name : typeof error}`);
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, "The compaction settings could not be read."));
    }
  },
};
