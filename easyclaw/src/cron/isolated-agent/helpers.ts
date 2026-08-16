import { hasOutboundReplyContent } from "openclaw/plugin-sdk/reply-payload";
import { DEFAULT_SENTRY_ACK_MAX_CHARS, stripSentryToken } from "../../auto-reply/sentry.js";
import type { ReplyPayload } from "../../auto-reply/types.js";
import { truncateUtf16Safe } from "../../utils.js";
import { shouldSkipSentryOnlyDelivery } from "../sentry-policy.js";

type DeliveryPayload = Pick<
  ReplyPayload,
  "text" | "mediaUrl" | "mediaUrls" | "interactive" | "channelData" | "isError"
>;

export type CronPayloadOutcome = {
  summary?: string;
  outputText?: string;
  synthesizedText?: string;
  declaredTaskFailure?: string;
  deliveryPayload?: DeliveryPayload;
  deliveryPayloads: DeliveryPayload[];
  deliveryPayloadHasStructuredContent: boolean;
  hasFatalErrorPayload: boolean;
  embeddedRunError?: string;
};

export const CRON_TASK_FAILURE_PREFIX = "TASK FAILED:";

export function resolveDeclaredCronTaskFailure(text: string | undefined): string | undefined {
  const firstLine = (text ?? "").trimStart().split(/\r?\n/, 1)[0]?.trim();
  if (!firstLine?.startsWith(CRON_TASK_FAILURE_PREFIX)) {
    return undefined;
  }
  return (
    firstLine.slice(CRON_TASK_FAILURE_PREFIX.length).trim() || "scheduled task reported failure"
  );
}

function resolveRunLevelErrorMessage(error: unknown): string | undefined {
  if (typeof error === "string") {
    return error.trim() || undefined;
  }
  if (error instanceof Error) {
    return error.message.trim() || undefined;
  }
  if (typeof error === "object" && error !== null && "message" in error) {
    const message = (error as { message?: unknown }).message;
    return typeof message === "string" ? message.trim() || undefined : undefined;
  }
  return undefined;
}

export function pickSummaryFromOutput(text: string | undefined) {
  const clean = (text ?? "").trim();
  if (!clean) {
    return undefined;
  }
  const limit = 2000;
  return clean.length > limit ? `${truncateUtf16Safe(clean, limit)}…` : clean;
}

export function pickSummaryFromPayloads(
  payloads: Array<{ text?: string | undefined; isError?: boolean }>,
) {
  for (let i = payloads.length - 1; i >= 0; i--) {
    if (payloads[i]?.isError) {
      continue;
    }
    const summary = pickSummaryFromOutput(payloads[i]?.text);
    if (summary) {
      return summary;
    }
  }
  for (let i = payloads.length - 1; i >= 0; i--) {
    const summary = pickSummaryFromOutput(payloads[i]?.text);
    if (summary) {
      return summary;
    }
  }
  return undefined;
}

export function pickLastNonEmptyTextFromPayloads(
  payloads: Array<{ text?: string | undefined; isError?: boolean }>,
) {
  for (let i = payloads.length - 1; i >= 0; i--) {
    if (payloads[i]?.isError) {
      continue;
    }
    const clean = (payloads[i]?.text ?? "").trim();
    if (clean) {
      return clean;
    }
  }
  for (let i = payloads.length - 1; i >= 0; i--) {
    const clean = (payloads[i]?.text ?? "").trim();
    if (clean) {
      return clean;
    }
  }
  return undefined;
}

export function pickLastDeliverablePayload(payloads: DeliveryPayload[]) {
  const isDeliverable = (p: DeliveryPayload) => {
    const hasInteractive = (p?.interactive?.blocks?.length ?? 0) > 0;
    const hasChannelData = Object.keys(p?.channelData ?? {}).length > 0;
    return hasOutboundReplyContent(p, { trimText: true }) || hasInteractive || hasChannelData;
  };
  for (let i = payloads.length - 1; i >= 0; i--) {
    if (payloads[i]?.isError) {
      continue;
    }
    if (isDeliverable(payloads[i])) {
      return payloads[i];
    }
  }
  for (let i = payloads.length - 1; i >= 0; i--) {
    if (isDeliverable(payloads[i])) {
      return payloads[i];
    }
  }
  return undefined;
}

/**
 * Check if delivery should be skipped because the agent signaled no user-visible update.
 * Returns true when any payload is a heartbeat ack token and no payload contains media.
 */
export function isSentryOnlyResponse(payloads: DeliveryPayload[], ackMaxChars: number) {
  return shouldSkipSentryOnlyDelivery(payloads, ackMaxChars);
}

/** Sent when a scheduled report runs but the agent had nothing to say. */
export const CRON_QUIET_RUN_NOTICE = "Nothing to report.";

/**
 * How a quiet-run notice names the schedule it came from.
 *
 * A bare "Nothing to report." is useless when several schedules deliver to the
 * same place: neither the operator nor an agent reading the channel can tell
 * which one spoke. The name carries the meaning, and the short id disambiguates
 * schedules that share a name, which is common when a job has been recreated.
 */
export function buildCronJobLabel(job: { id: string; name?: string }): string {
  const shortId = `job ${job.id.trim().slice(0, 8)}`;
  const name = job.name?.trim();
  return name ? `${name}, ${shortId}` : shortId;
}

/** "Nothing to report. (Morning briefing, job 1667be77)" */
export function buildQuietCronRunNotice(label?: string): string {
  const trimmed = label?.trim();
  return trimmed ? `${CRON_QUIET_RUN_NOTICE} (${trimmed})` : CRON_QUIET_RUN_NOTICE;
}

/**
 * Whether stripping the ack token left anything worth sending. Removing a
 * wrapped or punctuated token (`**SENTRY_OK**`, `SENTRY_OK.`) leaves markup
 * debris like `****` or `.`, which is not a report. Letters and numbers in any
 * script count as real content; markup, punctuation and lone emoji do not.
 */
function hasReadableContent(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text);
}

/**
 * Build the text for a quiet run that still has to be delivered.
 *
 * The Sentry ack token is an internal signal, so it never reaches the operator:
 * strip it and keep whatever narration the agent wrote around it, which is the
 * substantive part of an "all quiet" report. When nothing readable survives,
 * fall back to a notice naming the schedule, so the delivery is a legible
 * "nothing notable" from an identifiable job rather than an empty body, a bare
 * token or leftover markup.
 *
 * Only the fallback carries the label. The agent's own narration already says
 * what it is, and substantive deliveries are never labelled, so tagging it here
 * would be noise in one lane and inconsistent with the other.
 */
export function buildQuietCronDeliveryText(payloads: DeliveryPayload[], label?: string): string {
  const parts: string[] = [];
  for (const payload of payloads) {
    if (payload?.isError) {
      continue;
    }
    const stripped = stripSentryToken(payload?.text, { mode: "message" }).text.trim();
    if (stripped && hasReadableContent(stripped) && !parts.includes(stripped)) {
      parts.push(stripped);
    }
  }
  return parts.join("\n\n") || buildQuietCronRunNotice(label);
}

export function resolveSentryAckMaxChars(agentCfg?: { sentry?: { ackMaxChars?: number } }) {
  const raw = agentCfg?.sentry?.ackMaxChars ?? DEFAULT_SENTRY_ACK_MAX_CHARS;
  return Math.max(0, raw);
}

export function resolveCronPayloadOutcome(params: {
  payloads: DeliveryPayload[];
  runLevelError?: unknown;
}): CronPayloadOutcome {
  const firstText = params.payloads[0]?.text ?? "";
  const summary = pickSummaryFromPayloads(params.payloads) ?? pickSummaryFromOutput(firstText);
  const outputText = pickLastNonEmptyTextFromPayloads(params.payloads);
  const synthesizedText = outputText?.trim() || summary?.trim() || undefined;
  const declaredTaskFailure = resolveDeclaredCronTaskFailure(outputText);
  const deliveryPayload = pickLastDeliverablePayload(params.payloads);
  const deliveryPayloads =
    deliveryPayload !== undefined
      ? [deliveryPayload]
      : synthesizedText
        ? [{ text: synthesizedText }]
        : [];
  const deliveryPayloadHasStructuredContent =
    deliveryPayload?.mediaUrl !== undefined ||
    (deliveryPayload?.mediaUrls?.length ?? 0) > 0 ||
    (deliveryPayload?.interactive?.blocks?.length ?? 0) > 0 ||
    Object.keys(deliveryPayload?.channelData ?? {}).length > 0;
  const hasErrorPayload = params.payloads.some((payload) => payload?.isError === true);
  const hasSuccessfulPayload = deliveryPayload !== undefined && deliveryPayload.isError !== true;
  const hasRunLevelError = params.runLevelError !== undefined && params.runLevelError !== null;
  const hasFatalErrorPayload = hasRunLevelError || (hasErrorPayload && !hasSuccessfulPayload);
  const lastErrorPayloadText = [...params.payloads]
    .toReversed()
    .find((payload) => payload?.isError === true && Boolean(payload?.text?.trim()))
    ?.text?.trim();
  return {
    summary,
    outputText,
    synthesizedText,
    declaredTaskFailure,
    deliveryPayload,
    deliveryPayloads,
    deliveryPayloadHasStructuredContent,
    hasFatalErrorPayload,
    embeddedRunError: hasFatalErrorPayload
      ? (resolveRunLevelErrorMessage(params.runLevelError) ??
        lastErrorPayloadText ??
        "cron isolated run returned an error payload")
      : undefined,
  };
}
