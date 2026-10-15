import { appendCronStyleCurrentTimeLine, operatorTimeZoneForTurn } from "player-one/plugin-sdk/agent-runtime";
import { loadConfig } from "player-one/plugin-sdk/config-runtime";
import { resolveSessionKey, resolveStorePath, SessionStore } from "player-one/plugin-sdk/config-runtime";
import { emitSentryEvent, resolveIndicatorType } from "player-one/plugin-sdk/infra-runtime";
import { resolveSentryVisibility } from "player-one/plugin-sdk/infra-runtime";
import { hasOutboundReplyContent, resolveSendableOutboundReplyParts } from "player-one/plugin-sdk/reply-payload";
import { resolveSentryReplyPayload } from "player-one/plugin-sdk/reply-runtime";
import {
  DEFAULT_SENTRY_ACK_MAX_CHARS,
  resolveSentryPrompt,
  stripSentryToken,
} from "player-one/plugin-sdk/reply-runtime";
import { getReplyFromConfig } from "player-one/plugin-sdk/reply-runtime";
import { SENTRY_TOKEN } from "player-one/plugin-sdk/reply-runtime";
import { normalizeMainKey } from "player-one/plugin-sdk/routing";
import { getChildLogger } from "player-one/plugin-sdk/runtime-env";
import { redactIdentifier } from "player-one/plugin-sdk/text-runtime";
import { newConnectionId } from "../reconnect.js";
import { resolveWhatsAppSentryRecipients } from "../runtime-api.js";
import { sendMessageWhatsApp } from "../send.js";
import { formatError } from "../session.js";
import { whatsappHeartbeatLog } from "./loggers.js";
import { getSessionSnapshot } from "./session-snapshot.js";

export async function runWebSentryOnce(opts: {
  cfg?: ReturnType<typeof loadConfig>;
  to: string;
  verbose?: boolean;
  replyResolver?: typeof getReplyFromConfig;
  sender?: typeof sendMessageWhatsApp;
  sessionId?: string;
  overrideBody?: string;
  dryRun?: boolean;
}) {
  const { cfg: cfgOverride, to, verbose = false, sessionId, overrideBody, dryRun = false } = opts;
  const replyResolver = opts.replyResolver ?? getReplyFromConfig;
  const sender = opts.sender ?? sendMessageWhatsApp;
  const runId = newConnectionId();
  const redactedTo = redactIdentifier(to);
  const heartbeatLogger = getChildLogger({
    module: "web-heartbeat",
    runId,
    to: redactedTo,
  });

  const cfg = cfgOverride ?? loadConfig();

  // Resolve sentry visibility settings for WhatsApp
  const visibility = resolveSentryVisibility({ cfg, channel: "whatsapp" });
  const heartbeatOkText = SENTRY_TOKEN;

  const maybeSendHeartbeatOk = async (): Promise<boolean> => {
    if (!visibility.showOk) {
      return false;
    }
    if (dryRun) {
      whatsappHeartbeatLog.info(`[dry-run] sentry ok -> ${redactedTo}`);
      return false;
    }
    const sendResult = await sender(to, heartbeatOkText, { verbose });
    heartbeatLogger.info(
      {
        to: redactedTo,
        messageId: sendResult.messageId,
        chars: heartbeatOkText.length,
        reason: "heartbeat-ok",
      },
      "heartbeat ok sent",
    );
    whatsappHeartbeatLog.info(`sentry ok sent to ${redactedTo} (id ${sendResult.messageId})`);
    return true;
  };

  const sessionCfg = cfg.session;
  const sessionScope = sessionCfg?.scope ?? "per-sender";
  const mainKey = normalizeMainKey(sessionCfg?.mainKey);
  const sessionKey = resolveSessionKey(sessionScope, { From: to }, mainKey);
  if (sessionId) {
    const storePath = resolveStorePath(cfg.session?.store);
    await SessionStore.mutate(storePath, sessionKey, (current) => ({
      ...current,
      sessionId,
      updatedAt: Date.now(),
    }));
  }
  const sessionSnapshot = getSessionSnapshot(cfg, to, true);
  if (verbose) {
    heartbeatLogger.info(
      {
        to: redactedTo,
        sessionKey: sessionSnapshot.key,
        sessionId: sessionId ?? sessionSnapshot.entry?.sessionId ?? null,
        sessionFresh: sessionSnapshot.fresh,
        resetMode: sessionSnapshot.resetPolicy.mode,
        resetAtHour: sessionSnapshot.resetPolicy.atHour,
        idleMinutes: sessionSnapshot.resetPolicy.idleMinutes ?? null,
        dailyResetAt: sessionSnapshot.dailyResetAt ?? null,
        idleExpiresAt: sessionSnapshot.idleExpiresAt ?? null,
      },
      "heartbeat session snapshot",
    );
  }

  if (overrideBody && overrideBody.trim().length === 0) {
    throw new Error("Override body must be non-empty when provided.");
  }

  try {
    if (overrideBody) {
      if (dryRun) {
        whatsappHeartbeatLog.info(
          `[dry-run] web send -> ${redactedTo} (${overrideBody.trim().length} chars, manual message)`,
        );
        return;
      }
      const sendResult = await sender(to, overrideBody, { verbose });
      emitSentryEvent({
        status: "sent",
        to,
        preview: overrideBody.slice(0, 160),
        hasMedia: false,
        channel: "whatsapp",
        indicatorType: visibility.useIndicator ? resolveIndicatorType("sent") : undefined,
      });
      heartbeatLogger.info(
        {
          to: redactedTo,
          messageId: sendResult.messageId,
          chars: overrideBody.length,
          reason: "manual-message",
        },
        "manual sentry message sent",
      );
      whatsappHeartbeatLog.info(`manual sentry sent to ${redactedTo} (id ${sendResult.messageId})`);
      return;
    }

    if (!visibility.showAlerts && !visibility.showOk && !visibility.useIndicator) {
      heartbeatLogger.info({ to: redactedTo, reason: "alerts-disabled" }, "heartbeat skipped");
      emitSentryEvent({
        status: "skipped",
        to,
        reason: "alerts-disabled",
        channel: "whatsapp",
      });
      return;
    }

    const replyResult = await replyResolver(
      {
        Body: appendCronStyleCurrentTimeLine(
          resolveSentryPrompt(cfg.agents?.defaults?.sentry?.prompt),
          cfg,
          Date.now(),
          operatorTimeZoneForTurn({ sessionKey: sessionSnapshot.key }),
        ),
        From: to,
        To: to,
        MessageSid: sessionId ?? sessionSnapshot.entry?.sessionId,
      },
      { isSentry: true },
      cfg,
    );
    const replyPayload = resolveSentryReplyPayload(replyResult);

    if (!replyPayload || !hasOutboundReplyContent(replyPayload)) {
      heartbeatLogger.info(
        {
          to: redactedTo,
          reason: "empty-reply",
          sessionId: sessionSnapshot.entry?.sessionId ?? null,
        },
        "heartbeat skipped",
      );
      const okSent = await maybeSendHeartbeatOk();
      emitSentryEvent({
        status: "ok-empty",
        to,
        channel: "whatsapp",
        silent: !okSent,
        indicatorType: visibility.useIndicator ? resolveIndicatorType("ok-empty") : undefined,
      });
      return;
    }

    const reply = resolveSendableOutboundReplyParts(replyPayload);
    const hasMedia = reply.hasMedia;
    const ackMaxChars = Math.max(0, cfg.agents?.defaults?.sentry?.ackMaxChars ?? DEFAULT_SENTRY_ACK_MAX_CHARS);
    const stripped = stripSentryToken(replyPayload.text, {
      mode: "sentry",
      maxAckChars: ackMaxChars,
    });
    if (stripped.shouldSkip && !hasMedia) {
      // Don't let heartbeats keep sessions alive: restore previous updatedAt so idle expiry still works.
      const storePath = resolveStorePath(cfg.session?.store);
      if (sessionSnapshot.entry) {
        const restoredUpdatedAt = sessionSnapshot.entry.updatedAt;
        await SessionStore.update(storePath, sessionSnapshot.key, async () => ({
          updatedAt: restoredUpdatedAt,
        }));
      }

      heartbeatLogger.info(
        { to: redactedTo, reason: "heartbeat-token", rawLength: replyPayload.text?.length },
        "heartbeat skipped",
      );
      const okSent = await maybeSendHeartbeatOk();
      emitSentryEvent({
        status: "ok-token",
        to,
        channel: "whatsapp",
        silent: !okSent,
        indicatorType: visibility.useIndicator ? resolveIndicatorType("ok-token") : undefined,
      });
      return;
    }

    if (hasMedia) {
      heartbeatLogger.warn({ to: redactedTo }, "heartbeat reply contained media; sending text only");
    }

    const finalText = stripped.text || reply.text;

    // Check if alerts are disabled for WhatsApp
    if (!visibility.showAlerts) {
      heartbeatLogger.info({ to: redactedTo, reason: "alerts-disabled" }, "heartbeat skipped");
      emitSentryEvent({
        status: "skipped",
        to,
        reason: "alerts-disabled",
        preview: finalText.slice(0, 200),
        channel: "whatsapp",
        hasMedia,
        indicatorType: visibility.useIndicator ? resolveIndicatorType("sent") : undefined,
      });
      return;
    }

    if (dryRun) {
      heartbeatLogger.info({ to: redactedTo, reason: "dry-run", chars: finalText.length }, "heartbeat dry-run");
      whatsappHeartbeatLog.info(`[dry-run] sentry -> ${redactedTo} (${finalText.length} chars)`);
      return;
    }

    const sendResult = await sender(to, finalText, { verbose });
    emitSentryEvent({
      status: "sent",
      to,
      preview: finalText.slice(0, 160),
      hasMedia,
      channel: "whatsapp",
      indicatorType: visibility.useIndicator ? resolveIndicatorType("sent") : undefined,
    });
    heartbeatLogger.info(
      {
        to: redactedTo,
        messageId: sendResult.messageId,
        chars: finalText.length,
      },
      "heartbeat sent",
    );
    whatsappHeartbeatLog.info(`sentry alert sent to ${redactedTo}`);
  } catch (err) {
    const reason = formatError(err);
    heartbeatLogger.warn({ to: redactedTo, error: reason }, "heartbeat failed");
    whatsappHeartbeatLog.warn(`sentry failed (${reason})`);
    emitSentryEvent({
      status: "failed",
      to,
      reason,
      channel: "whatsapp",
      indicatorType: visibility.useIndicator ? resolveIndicatorType("failed") : undefined,
    });
    throw err;
  }
}

export function resolveSentryRecipients(cfg: ReturnType<typeof loadConfig>, opts: { to?: string; all?: boolean } = {}) {
  return resolveWhatsAppSentryRecipients(cfg, opts);
}
