export type SentryReasonKind =
  | "retry"
  | "interval"
  | "manual"
  | "exec-event"
  | "wake"
  | "outside-events"
  | "cron"
  | "hook"
  | "other";

function trimReason(reason?: string): string {
  return typeof reason === "string" ? reason.trim() : "";
}

export function normalizeSentryWakeReason(reason?: string): string {
  const trimmed = trimReason(reason);
  return trimmed.length > 0 ? trimmed : "requested";
}

export function resolveSentryReasonKind(reason?: string): SentryReasonKind {
  const trimmed = trimReason(reason);
  if (trimmed === "retry") {
    return "retry";
  }
  if (trimmed === "interval") {
    return "interval";
  }
  if (trimmed === "manual") {
    return "manual";
  }
  if (trimmed === "exec-event") {
    return "exec-event";
  }
  if (trimmed === "wake") {
    return "wake";
  }
  if (trimmed === "outside-events") {
    return "outside-events";
  }
  if (trimmed.startsWith("acp:spawn:")) {
    return "wake";
  }
  if (trimmed.startsWith("cron:")) {
    return "cron";
  }
  if (trimmed.startsWith("hook:")) {
    return "hook";
  }
  return "other";
}

export function isSentryEventDrivenReason(reason?: string): boolean {
  const kind = resolveSentryReasonKind(reason);
  return kind === "exec-event" || kind === "cron" || kind === "wake" || kind === "outside-events" || kind === "hook";
}

export function isSentryActionWakeReason(reason?: string): boolean {
  const kind = resolveSentryReasonKind(reason);
  return kind === "manual" || kind === "exec-event" || kind === "hook";
}
