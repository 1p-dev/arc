import type { OpenClawPluginApi } from "openclaw/plugin-sdk";

import {
  sessionIndexAddTokens,
  sessionIndexOnEnd,
  sessionIndexOnMessage,
  sessionIndexOnStart,
  sessionIndexSetLastTurnPromptTokens,
  sessionIndexSetModelProvider,
} from "../session-index.js";
import {
  emitChatCompactionEnd,
  emitChatCompactionStart,
  emitSessionIndexUpdated,
} from "../events/publishers.js";
import { autoTouchForSession as autoTouchForSessionV4 } from "../runtime/dispatcher.js";

/**
 * Install the four hooks that keep the per-session SQLite index in sync
 * with the live EasyClaw transcript events:
 *
 *   - `session_start` — insert the row (sessionKey + sessionId + agentId)
 *   - `session_end` — record messageCount + durationMs
 *   - `before_message_write` — extract text content from each transcript
 *     entry, update the session's last-text + message-count, AND fire the
 *     Flow Runtime v4 outbound auto-touch (SURFACE.md § 7) so any pending
 *     asks on this session reset their idle deadlines whenever the
 *     assistant produces non-empty output. Inbound auto-touch is handled
 *     by the dispatcher's message_received handler — this is the
 *     outbound counterpart.
 *   - `llm_output` — accumulate input/output token counts on the session
 *     row (the prompt-capture llm_output hook in `hooks/llm-capture.ts`
 *     stores the per-agent latest input; this one keeps per-session
 *     running totals for the dashboard).
 *
 * Every handler is best-effort: a thrown error is logged and swallowed
 * so the hook chain never breaks on a session-index failure.
 */
export function installSessionIndexHooks(api: OpenClawPluginApi): void {
  api.on("session_start", (_event: any, ctx: any) => {
    const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
    const sessionId = typeof _event.sessionId === "string" ? _event.sessionId : "";
    if (!sessionKey) return;
    try {
      sessionIndexOnStart({ sessionKey, sessionId, agentId: ctx.agentId });
      emitSessionIndexUpdated(sessionKey, { action: "session_start", agentId: ctx.agentId });
    } catch (err) {
      api.logger.warn(`session-index: session_start failed: ${err}`);
    }
  });

  api.on("session_end", (_event: any, ctx: any) => {
    const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
    if (!sessionKey) return;
    try {
      sessionIndexOnEnd({
        sessionKey,
        messageCount: typeof _event.messageCount === "number" ? _event.messageCount : undefined,
        durationMs: typeof _event.durationMs === "number" ? _event.durationMs : undefined,
      });
      emitSessionIndexUpdated(sessionKey, { action: "session_end", agentId: ctx.agentId });
    } catch (err) {
      api.logger.warn(`session-index: session_end failed: ${err}`);
    }
  });

  api.on("before_message_write", (_event: any, ctx: any) => {
    const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
    if (!sessionKey) return;
    const msg = _event.message;
    if (!msg) return;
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
    if (!text.trim()) return;
    // Gateway system entries (call started/ended, errors, notices) are stored
    // as user-role messages with internal_system provenance -- bookkeeping,
    // not conversation, so they must not drive titles or previews.
    const internal = (msg as { provenance?: { kind?: string } }).provenance?.kind === "internal_system";
    try {
      sessionIndexOnMessage({ sessionKey, text, role, agentId: ctx.agentId, internal });
      emitSessionIndexUpdated(sessionKey, { action: "message", agentId: ctx.agentId });
    } catch (err) {
      api.logger.warn(`session-index: before_message_write failed: ${err}`);
    }

    // Flow Runtime v4 — outbound auto-touch (SURFACE.md § 7). When
    // the assistant produces a non-empty outbound on a session that
    // owns open pending asks, reset their idle deadlines. This is
    // the outbound counterpart to the inbound auto-touch already in
    // the dispatcher's message_received handler. Without this, an
    // ask whose host is doing all the talking would idle-time-out
    // mid-conversation. Best-effort only; failures are logged but
    // never block the message write.
    if (role === "assistant") {
      try {
        autoTouchForSessionV4(sessionKey);
      } catch (err) {
        api.logger.warn(`[runtime auto-touch] outbound: ${(err as Error).message}`);
      }
    }
  });

  // Capture the session's active model + provider at request time. The
  // provider id is what the topbar usage chips filter on, so persisting it
  // here lets `debug.session.tokenUsage` aggregate per-provider sums with one
  // indexed SQL query instead of parsing every sessions.json on each poll.
  api.on("llm_input", (_event: any, ctx: any) => {
    const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
    if (!sessionKey) return;
    const model = typeof _event.model === "string" ? _event.model : undefined;
    const provider = typeof _event.provider === "string" ? _event.provider : undefined;
    if (!model && !provider) return;
    try {
      sessionIndexSetModelProvider(sessionKey, model, provider);
    } catch (err) {
      api.logger.warn(`session-index: llm_input model capture failed: ${err}`);
    }
  });

  api.on("llm_output", (_event: any, ctx: any) => {
    const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
    if (!sessionKey) return;
    const usage = _event.usage;
    if (!usage) return;
    const input = typeof usage.input === "number" ? usage.input : 0;
    const output = typeof usage.output === "number" ? usage.output : 0;
    // Last-turn outgoing prompt size = fresh input + cached prompt prefix
    // (read + write). This is what actually has to fit a candidate model's
    // window when the user is offered a /model switch -- the cumulative
    // `inputTokens` figure is per-session and grows past any window on long
    // chats even when the real prompt has been compacted down. The model
    // picker (UI side) prefers `lastTurnPromptTokens` over the cumulative.
    const cacheRead = typeof usage.cacheRead === "number" ? usage.cacheRead : 0;
    const cacheWrite = typeof usage.cacheWrite === "number" ? usage.cacheWrite : 0;
    const lastTurnPromptTokens = input + cacheRead + cacheWrite;
    if (input === 0 && output === 0 && lastTurnPromptTokens === 0) return;
    try {
      sessionIndexAddTokens(sessionKey, input, output, lastTurnPromptTokens);
    } catch (err) {
      api.logger.warn(`session-index: llm_output failed: ${err}`);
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
  // before_compaction hook). UI subscribes once and drives the same animated
  // "Compacting…" indicator regardless of trigger.
  api.on("before_compaction", (_event: any, ctx: any) => {
    const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
    if (!sessionKey) return;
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
      api.logger.warn(`session-index: before_compaction emit failed: ${err}`);
    }
  });

  api.on("after_compaction", (_event: any, ctx: any) => {
    const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
    if (!sessionKey) return;
    const tokenCount = typeof _event.tokenCount === "number" ? _event.tokenCount : null;
    const tokenCountValid =
      tokenCount != null && Number.isFinite(tokenCount) && tokenCount >= 0;
    try {
      // Always broadcast the end signal even when no usable tokenCount is
      // available -- the overflow recovery path in run.ts doesn't always have
      // a tokensAfter value to hand off, and a missing tokenCount must NOT
      // suppress the UI's "Compacting…" indicator dismissal. The session-index
      // updates below still gate on the count.
      emitChatCompactionEnd(sessionKey, {
        agentId: ctx.agentId,
        tokensAfter: tokenCountValid ? tokenCount : undefined,
        compactedCount:
          typeof _event.compactedCount === "number" ? _event.compactedCount : undefined,
      });
      if (tokenCountValid) {
        sessionIndexSetLastTurnPromptTokens(sessionKey, tokenCount as number);
      }
      // Broadcast even when no usable tokenCount is available. The DB write
      // needs a number; the broadcast just tells watchers "session changed,
      // re-fetch". Without an unconditional broadcast, the overflow path
      // (which often has no tokensAfter) leaves the sidebar + picker stale
      // until the next llm_output, even though chat.compaction.end already
      // triggered a doFetch on the active thread. Recipients re-fetch from
      // the DB which now reflects whatever the row currently is.
      emitSessionIndexUpdated(sessionKey, { action: "after_compaction", agentId: ctx.agentId });
    } catch (err) {
      api.logger.warn(`session-index: after_compaction failed: ${err}`);
    }
  });
}
