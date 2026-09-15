import { invalidateContextUsageCache } from "../agents/tools/sessions/context-usage.js";
import {
  SESSION_USAGE_SCHEMA_VERSION,
  sessionIndexAddTokens,
  sessionIndexGetUsage,
  sessionIndexOnCompaction,
  sessionIndexOnEnd,
  sessionIndexOnMessage,
  sessionIndexOnStart,
  sessionIndexSetModelProvider,
} from "../chat-catalog/session-index.js";
import {
  emitChatCompactionEnd,
  emitChatCompactionStart,
  emitSessionIndexUpdated,
} from "../infra/domain-events/publishers.js";
import type { EasyPluginApi } from "../plugins/types.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { recordSessionCompactionPolicy } from "./context-usage.js";
import { derivePromptTokensFromRawUsage } from "./last-call-usage.js";
import { loadSessionMeta, loadSessionMetaPoint } from "./session-files.js";
import { lineageFromEntry } from "./session-lineage.js";
import { reconcileAuthoritativeSessionTitle, setAuthoritativeSessionTitle } from "./session-title-authority.js";
import { hasDynamicSurface } from "./surface-presence.js";

const MAX_UNSUPPORTED_USAGE_MEMO = 512;
const unsupportedUsageSessions = new Map<string, string>();

function rememberUnsupportedUsage(sessionKey: string, sessionId: string): void {
  unsupportedUsageSessions.delete(sessionKey);
  unsupportedUsageSessions.set(sessionKey, sessionId);
  if (unsupportedUsageSessions.size <= MAX_UNSUPPORTED_USAGE_MEMO) {
    return;
  }
  const oldest = unsupportedUsageSessions.keys().next().value;
  if (typeof oldest === "string") {
    unsupportedUsageSessions.delete(oldest);
  }
}

async function selfHealUsageTracking(params: {
  sessionKey: string;
  sessionId: string;
  agentId?: string;
}): Promise<void> {
  const indexed = sessionIndexGetUsage(params.sessionKey);
  if (indexed?.sessionId === params.sessionId && indexed.usageSchemaVersion === SESSION_USAGE_SCHEMA_VERSION) {
    return;
  }
  if (unsupportedUsageSessions.get(params.sessionKey) === params.sessionId) {
    return;
  }

  const meta = await loadSessionMeta(params.sessionKey);
  const authoritativeSessionId = typeof meta?.sessionId === "string" ? meta.sessionId : "";
  if (authoritativeSessionId !== params.sessionId) {
    return;
  }
  if (meta?.easySessionVersion !== SESSION_USAGE_SCHEMA_VERSION) {
    rememberUnsupportedUsage(params.sessionKey, params.sessionId);
    return;
  }

  unsupportedUsageSessions.delete(params.sessionKey);
  sessionIndexOnStart({
    sessionKey: params.sessionKey,
    sessionId: params.sessionId,
    agentId: params.agentId,
    easySessionVersion: SESSION_USAGE_SCHEMA_VERSION,
  });
}

/**
 * Install the hooks that keep the per-session SQLite index in sync
 * with the live Easy transcript events:
 *
 *   - `session_start` — insert the row (sessionKey + sessionId + agentId)
 *   - `session_end` — record messageCount + durationMs
 *   - `subagent_spawned` — use the supplied task/session label instead of
 *     deriving a title from the synthetic worker bootstrap message
 *   - `before_message_write` — extract text content from each transcript
 *     entry, update the session's last-text + message-count. (The Flow
 *     Runtime v4 outbound auto-touch that used to ride this hook is the
 *     dispatcher's own `before_message_write` observer now, beside its
 *     inbound counterpart.)
 *   - `llm_output` — accumulate input/output token counts on the session
 *     row (the prompt-capture llm_output hook in `hooks/llm-capture.ts`
 *     stores the per-agent latest input; this one keeps per-session
 *     running totals for the dashboard).
 *
 * Every handler is best-effort: a thrown error is logged and swallowed
 * so the hook chain never breaks on a session-index failure.
 */
export function installSessionIndexHooks(api: EasyPluginApi): void {
  api.on("session_start", async (_event: any, ctx: any) => {
    const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
    const sessionId = typeof _event.sessionId === "string" ? _event.sessionId : "";
    if (!sessionKey) {
      return;
    }
    try {
      const meta = loadSessionMetaPoint(sessionKey, ctx.agentId);
      if (meta?.sessionId !== sessionId) {
        return;
      }
      unsupportedUsageSessions.delete(sessionKey);
      // Projected from the entry the guard above has already point-read, so
      // the sidebar can filter helper chats in SQL without this hook adding a
      // read to a turn path.
      const lineage = lineageFromEntry(sessionKey, meta);
      const titleCandidate = sessionIndexOnStart({
        sessionKey,
        sessionId,
        agentId: ctx.agentId,
        easySessionVersion: typeof _event.easySessionVersion === "number" ? _event.easySessionVersion : undefined,
        lineage,
      });
      const reconciled = await reconcileAuthoritativeSessionTitle(sessionKey, ctx.agentId);
      if (titleCandidate && !reconciled.current?.title) {
        await setAuthoritativeSessionTitle({
          sessionKey,
          agentId: ctx.agentId,
          title: titleCandidate,
          source: "derived",
        });
      }
      invalidateContextUsageCache(sessionKey);
      // The lead and root travel on the event so an open chat's team view can
      // tell its own new helper from every other chat's traffic without a
      // request per event (ui/src/hooks/useSessionTeam.ts).
      emitSessionIndexUpdated(sessionKey, {
        action: "session_start",
        agentId: ctx.agentId,
        leadKey: lineage.leadKey,
        rootKey: lineage.rootKey,
      });
    } catch (err) {
      api.logger.warn(`session-index: session_start failed: ${textFromUnknown(err)}`);
    }
  });

  api.on("session_end", (_event: any, ctx: any) => {
    const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
    if (!sessionKey) {
      return;
    }
    try {
      sessionIndexOnEnd({
        sessionKey,
        messageCount: typeof _event.messageCount === "number" ? _event.messageCount : undefined,
        durationMs: typeof _event.durationMs === "number" ? _event.durationMs : undefined,
      });
      emitSessionIndexUpdated(sessionKey, { action: "session_end", agentId: ctx.agentId });
    } catch (err) {
      api.logger.warn(`session-index: session_end failed: ${textFromUnknown(err)}`);
    }
  });

  api.on("subagent_spawned", async (_event: any) => {
    const sessionKey = typeof _event.childSessionKey === "string" ? _event.childSessionKey : "";
    const label = typeof _event.label === "string" ? _event.label.trim() : "";
    if (!sessionKey || !label) {
      return;
    }
    try {
      await setAuthoritativeSessionTitle({
        sessionKey,
        agentId: typeof _event.agentId === "string" ? _event.agentId : undefined,
        title: label,
        source: "system",
      });
    } catch (err) {
      api.logger.warn(`session-index: subagent label failed: ${textFromUnknown(err)}`);
    }
  });

  api.on("before_message_write", (_event: any, ctx: any) => {
    const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
    if (!sessionKey) {
      return;
    }
    const msg = _event.message;
    if (!msg) {
      return;
    }
    // Extract text content from the message
    const role = typeof msg.role === "string" ? msg.role : undefined;
    let text = "";
    if (typeof msg.content === "string") {
      text = msg.content;
    } else if (Array.isArray(msg.content)) {
      text = msg.content
        .filter((p: any) => p.type === "text" && typeof p.text === "string")
        .map((p: any) => p.text)
        .join("\n");
    }
    if (!text.trim()) {
      return;
    }
    // Runtime system entries (call started/ended, errors, notices) are stored
    // as user-role messages with internal_system provenance -- bookkeeping,
    // not conversation, so they must not drive titles or previews.
    const internal = (msg as { provenance?: { kind?: string } }).provenance?.kind === "internal_system";
    try {
      // An assistant reply makes an unattended thread unread. Presence is an
      // in-memory point lookup; the decision is folded into the existing
      // session-index UPDATE, so this adds no database call to the turn path.
      const unread = role === "assistant" ? !hasDynamicSurface(sessionKey, "webchat") : undefined;
      const { titleCandidate, leadKey, rootKey } = sessionIndexOnMessage({
        sessionKey,
        text,
        role,
        agentId: ctx.agentId,
        internal,
        unread,
      });
      // Lineage on the event, as on session_start: it is what lets the team
      // view ignore every unrelated chat's messages and still catch a helper
      // spawned for the open chat before its first answer.
      emitSessionIndexUpdated(sessionKey, { action: "message", agentId: ctx.agentId, leadKey, rootKey });
      if (titleCandidate) {
        // before_message_write is sync-only. The title store serialises writes
        // independently, so contain this best-effort async projection here.
        void setAuthoritativeSessionTitle({
          sessionKey,
          agentId: ctx.agentId,
          title: titleCandidate,
          source: "derived",
        }).catch((err) => {
          api.logger.warn(`session-index: before_message_write title update failed: ${err}`);
        });
      }
    } catch (err) {
      api.logger.warn(`session-index: before_message_write failed: ${textFromUnknown(err)}`);
    }
  });

  // Capture the session's active model + provider at request time. The
  // provider id is what the topbar usage chips filter on, so persisting it
  // here lets `debug.session.tokenUsage` aggregate per-provider sums with one
  // indexed SQL query instead of parsing every sessions.json on each poll.
  api.on("llm_input", (_event: any, ctx: any) => {
    const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
    if (!sessionKey) {
      return;
    }
    const model = typeof _event.model === "string" ? _event.model : undefined;
    const provider = typeof _event.provider === "string" ? _event.provider : undefined;
    if (!model && !provider) {
      return;
    }
    try {
      sessionIndexSetModelProvider(sessionKey, model, provider);
    } catch (err) {
      api.logger.warn(`session-index: llm_input model capture failed: ${textFromUnknown(err)}`);
    }
  });

  api.on("llm_output", async (_event: any, ctx: any) => {
    const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
    if (!sessionKey) {
      return;
    }
    const usage = _event.usage;
    if (!usage) {
      return;
    }
    const contextSessionId = typeof ctx.sessionId === "string" ? ctx.sessionId : "";
    const eventSessionId = typeof _event.sessionId === "string" ? _event.sessionId : "";
    if (contextSessionId && eventSessionId && contextSessionId !== eventSessionId) {
      return;
    }
    const sessionId = contextSessionId || eventSessionId;
    if (!sessionId) {
      return;
    }
    // `usage` is the per-turn TOTAL accumulated across every model sub-call of
    // the agentic tool loop (`getUsageTotals()`). Its `input`/`output` are the
    // right thing to ADD to the CUMULATIVE columns -- those are meant to grow.
    const input = typeof usage.input === "number" ? usage.input : 0;
    const output = typeof usage.output === "number" ? usage.output : 0;
    const cacheRead = typeof usage.cacheRead === "number" ? usage.cacheRead : 0;
    const cacheWrite = typeof usage.cacheWrite === "number" ? usage.cacheWrite : 0;
    // `lastTurnPromptTokens` must be the TRUE current context-window occupancy
    // = the FINAL sub-call's outgoing prompt only, NOT the summed `usage`. With
    // prompt caching each sub-call re-reports the cached prefix in `cacheRead`,
    // so `input + cacheRead + cacheWrite` over the SUM triple-counts it and
    // balloons a ~357k context to ~1M on a 3-call turn -- which then trips the
    // gauge's over-window guard and falsely pins it to 100%. The runtime
    // computes the last-call figure for us and ships it as
    // `lastCallPromptTokens`; fall back to normalising the raw
    // `lastAssistant.usage` for runtimes that predate that field.
    let lastTurnPromptTokens =
      typeof _event.lastCallPromptTokens === "number" && _event.lastCallPromptTokens > 0
        ? _event.lastCallPromptTokens
        : 0;
    if (lastTurnPromptTokens === 0) {
      lastTurnPromptTokens = derivePromptTokensFromRawUsage(
        // secret-scan-ok (function call, not a secret)
        (_event.lastAssistant as { usage?: unknown } | undefined)?.usage,
      );
    }
    // Last-call trio for the per-turn columns: same reasoning as
    // lastTurnPromptTokens above -- the summed cacheRead re-counts the cached
    // prefix once per sub-call, so a two-call turn reports ~2x the real prefix.
    // Newer runtimes ship it as `lastCallUsage`; absent that, the summed
    // figures remain the (legacy, inflated) fallback below.
    const lastCall = _event.lastCallUsage as
      | { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }
      | undefined;
    const lastTurnInput = typeof lastCall?.input === "number" ? lastCall.input : undefined;
    // Output joins its three siblings on the last call rather than the summed
    // turn. It was the odd one out, which left the per-turn quartet mixing two
    // different quantities, and it is also what the context gauge needs: the
    // stored prompt is the FINAL sub-call's, so only that call's completion is
    // missing from current occupancy. Adding the summed output instead would
    // re-count every earlier sub-call reply, which the prompt already contains.
    const lastTurnOutput = typeof lastCall?.output === "number" ? lastCall.output : undefined;
    const lastTurnCacheRead = typeof lastCall?.cacheRead === "number" ? lastCall.cacheRead : undefined;
    const lastTurnCacheWrite = typeof lastCall?.cacheWrite === "number" ? lastCall.cacheWrite : undefined;
    if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0 && lastTurnPromptTokens === 0) {
      return;
    }
    try {
      await selfHealUsageTracking({ sessionKey, sessionId, agentId: ctx.agentId });
    } catch (err) {
      api.logger.warn(`session-index: usage version check failed: ${textFromUnknown(err)}`);
    }
    try {
      // Pass `undefined` (not 0) when we have no last-call figure so the column
      // KEEPS its previous good value rather than being clobbered.
      sessionIndexAddTokens({
        sessionKey,
        sessionId,
        input,
        output,
        cacheRead,
        cacheWrite,
        lastTurnPromptTokens: lastTurnPromptTokens || undefined, // secret-scan-ok -- numeric usage count
        lastTurnInput,
        lastTurnOutput,
        lastTurnCacheRead,
        lastTurnCacheWrite,
      });
      recordSessionCompactionPolicy({
        sessionKey,
        sessionId,
        provider: typeof _event.provider === "string" ? _event.provider : undefined,
        model: typeof _event.model === "string" ? _event.model : undefined,
        contextWindowTokens: typeof _event.contextWindowTokens === "number" ? _event.contextWindowTokens : undefined,
        warningBoundaryTokens:
          typeof _event.warningBoundaryTokens === "number" ? _event.warningBoundaryTokens : undefined,
        compactionTriggerTokens:
          typeof _event.compactionTriggerTokens === "number" ? _event.compactionTriggerTokens : undefined,
        suppression: _event.suppression === "openai_server" ? "openai_server" : undefined,
      });
      invalidateContextUsageCache(sessionKey);
    } catch (err) {
      api.logger.warn(`session-index: llm_output failed: ${textFromUnknown(err)}`);
    }
  });

  // Compaction trims the transcript on disk and emits `after_compaction` with
  // the POST-compaction tokenCount. No `llm_output` fires (no API call) so
  // `lastTurnPromptTokens` would otherwise sit at the stale pre-compaction
  // value until the operator's next message -- which keeps the model picker
  // reporting "Too small" on a thread the operator has just compacted. Write
  // the post-compaction size directly so the picker rechecks immediately.
  // Unified compaction signal -- start. Fires for BOTH manual /compact and
  // the runner's overflow auto-compaction (both call sites go through the
  // before_compaction hook). The UI uses this only to reconcile the durable
  // typed status row promptly; the broadcast itself is not display state.
  api.on("before_compaction", (_event: any, ctx: any) => {
    const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
    if (!sessionKey) {
      return;
    }
    try {
      emitChatCompactionStart(sessionKey, {
        agentId: ctx.agentId,
        // Runtime context carries `trigger` ("manual" | "overflow" | "hook").
        // Best-effort -- not every caller fills it.
        trigger:
          typeof (ctx as { trigger?: unknown }).trigger === "string"
            ? (ctx as { trigger?: string }).trigger
            : undefined,
      });
    } catch (err) {
      api.logger.warn(`session-index: before_compaction emit failed: ${textFromUnknown(err)}`);
    }
  });

  api.on("after_compaction", (_event: any, ctx: any) => {
    const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
    if (!sessionKey) {
      return;
    }
    const tokenCount = typeof _event.tokenCount === "number" ? _event.tokenCount : null;
    const tokenCountValid = tokenCount != null && Number.isFinite(tokenCount) && tokenCount >= 0;
    try {
      // Always broadcast the end signal even when no usable tokenCount is
      // available -- the overflow recovery path in run.ts doesn't always have
      // a tokensAfter value to hand off, and a missing tokenCount must NOT
      // suppress transcript reconciliation. The durable terminal status closes
      // the indicator; this signal accelerates the structural history reset.
      // The session-index prompt-size update below gates on the count; the
      // detailed usage segment resets regardless.
      emitChatCompactionEnd(sessionKey, {
        agentId: ctx.agentId,
        tokensAfter: tokenCountValid ? tokenCount : undefined,
        compactedCount: typeof _event.compactedCount === "number" ? _event.compactedCount : undefined,
      });
      sessionIndexOnCompaction(sessionKey, tokenCountValid ? (tokenCount as number) : undefined);
      invalidateContextUsageCache(sessionKey);
      // Broadcast even when no usable tokenCount is available so watchers
      // re-fetch the reset segment after every compaction path.
      emitSessionIndexUpdated(sessionKey, { action: "after_compaction", agentId: ctx.agentId });
    } catch (err) {
      api.logger.warn(`session-index: after_compaction failed: ${textFromUnknown(err)}`);
    }
  });
}
