// Cron job utilities: types, formatting, validation, and template presets.

// ---------------------------------------------------------------------------
// Types (mirroring Player One runtime cron schema)
// ---------------------------------------------------------------------------

/** Weekdays as the runtime stores them (`runtime/src/cron/times.ts`), Monday first. */
export const CRON_WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type CronWeekday = (typeof CRON_WEEKDAYS)[number];
/** The most clock times one rule holds, and the most rules one schedule holds (the runtime's limits). */
export const CRON_TIMES_MAX = 24;
export const CRON_TIMES_RULES_MAX = 24;

/** One rule of a `times` schedule: its weekdays (absent for every day) and its 24-hour HH:MM times. */
export type CronTimesRule = { days?: CronWeekday[]; times: string[] };

export type CronSchedule =
  | { kind: "at"; at: string }
  | { kind: "every"; everyMs: number; anchorMs?: number }
  | { kind: "cron"; expr: string; tz?: string; staggerMs?: number }
  /** Fixed clock times by rules, each with its own weekdays and times. */
  | { kind: "times"; rules: CronTimesRule[]; tz?: string };

export type CronSessionTarget = "main" | "isolated" | "current" | `session:${string}`;
// How the form models the session target. `session` pairs with `sessionId` to
// build `session:<id>`. `current` only appears when editing a job an agent created
// from a chat: the form preserves it but does not offer it for brand-new jobs (there
// is no "current chat" on the Scheduled Jobs page).
export type CronSessionTargetKind = "isolated" | "main" | "current" | "session";
export type CronWakeMode = "next-sentry" | "now";
export type CronRunStatus = "ok" | "error" | "skipped";
export type CronDeliveryStatus = "delivered" | "not-delivered" | "unknown" | "not-requested";
/**
 * `chat` posts each run's answer back into the web chat the job was made in
 * (`delivery.sessionKey`, recorded by the runtime), as the agent's message.
 */
export type CronDeliveryMode = "none" | "announce" | "webhook" | "chat";

export type CronPayload =
  | { kind: "systemEvent"; text: string }
  | {
      kind: "sessionInput";
      systemMessage: string;
      uiMessage: string;
      maxRuns: number;
    }
  | {
      kind: "agentTurn";
      message: string;
      model?: string;
      fallbacks?: string[];
      thinking?: string;
      timeoutSeconds?: number;
      lightContext?: boolean;
      deliver?: boolean;
      channel?: string;
      to?: string;
      bestEffortDeliver?: boolean;
    };

export type CronDelivery = {
  mode: CronDeliveryMode;
  channel?: string;
  to?: string;
  /** The chat a `chat` delivery posts into: the job's own, recorded by the runtime. */
  sessionKey?: string;
  accountId?: string;
  bestEffort?: boolean;
  deliverWhenQuiet?: boolean;
  failureDestination?: {
    channel?: string;
    to?: string;
    accountId?: string;
    mode?: "announce" | "webhook";
  };
};

export type CronFailureAlert = {
  after?: number;
  channel?: string;
  to?: string;
  cooldownMs?: number;
  mode?: "announce" | "webhook";
  accountId?: string;
};

export type CronJobState = {
  nextRunAtMs?: number;
  runningAtMs?: number;
  lastRunAtMs?: number;
  lastRunStatus?: CronRunStatus;
  lastStatus?: CronRunStatus;
  lastError?: string;
  lastDurationMs?: number;
  consecutiveErrors?: number;
  completedRuns?: number;
  lastDeliveryStatus?: CronDeliveryStatus;
  lastDeliveryError?: string;
  lastDelivered?: boolean;
  /** A one-time task stopped after a failed run that may already have done part of its work. */
  stoppedAfterActing?: true;
};

export type CronJob = {
  id: string;
  name: string;
  description?: string;
  agentId?: string;
  sessionKey?: string;
  enabled: boolean;
  deleteAfterRun?: boolean;
  createdAtMs: number;
  updatedAtMs: number;
  schedule: CronSchedule;
  sessionTarget: CronSessionTarget;
  wakeMode: CronWakeMode;
  payload: CronPayload;
  delivery?: CronDelivery;
  failureAlert?: CronFailureAlert | false;
  state: CronJobState;
};

export type CronRunLogEntry = {
  ts: number;
  jobId: string;
  action: "finished";
  status?: CronRunStatus;
  error?: string;
  summary?: string;
  delivered?: boolean;
  deliveryStatus?: CronDeliveryStatus;
  deliveryError?: string;
  sessionId?: string;
  sessionKey?: string;
  runAtMs?: number;
  durationMs?: number;
  nextRunAtMs?: number;
  model?: string;
  provider?: string;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
    cache_read_tokens?: number;
    cache_write_tokens?: number;
  };
  /** Why a model of the job's list was passed over. */
  modelNotice?: string;
  jobName?: string;
};

export type CronStatus = {
  running: boolean;
  jobCount: number;
  enabledCount: number;
  nextRunAtMs?: number;
  /** Where a cron job with no timezone of its own runs: the runtime's timezone. */
  timezone?: string;
};

// ---------------------------------------------------------------------------
// Form state
// ---------------------------------------------------------------------------

export type CronFormTimesRule = { days: CronWeekday[]; times: string[] };

export type CronFormState = {
  name: string;
  description: string;
  agentId: string;
  enabled: boolean;
  deleteAfterRun: boolean;
  scheduleKind: "at" | "every" | "cron" | "times";
  scheduleAt: string;
  everyAmount: string;
  everyUnit: "seconds" | "minutes" | "hours" | "days";
  cronExpr: string;
  /** The timezone of a wall-clock schedule, cron or times; empty means the runtime's. */
  cronTz: string;
  /** The Times tab's rule rows: weekdays (all seven means every day) and times as the inputs hold them. */
  timesRules: CronFormTimesRule[];
  sessionTargetKind: CronSessionTargetKind;
  sessionId: string;
  wakeMode: CronWakeMode;
  payloadKind: "systemEvent" | "agentTurn";
  payloadText: string;
  payloadModel: string;
  payloadThinking: string;
  timeoutSeconds: string;
  deliveryMode: CronDeliveryMode;
  deliveryChannel: string;
  deliveryTo: string;
  deliveryBestEffort: boolean;
  deliverWhenQuiet: boolean;
  failureAlertEnabled: boolean;
  failureAlertAfter: string;
  failureAlertCooldownSeconds: string;
};

export const DEFAULT_FORM: CronFormState = {
  name: "",
  description: "",
  agentId: "",
  enabled: true,
  deleteAfterRun: false,
  scheduleKind: "cron",
  scheduleAt: "",
  everyAmount: "30",
  everyUnit: "minutes",
  cronExpr: "0 7 * * *",
  cronTz: Intl.DateTimeFormat().resolvedOptions().timeZone,
  timesRules: [{ days: [...CRON_WEEKDAYS], times: ["08:00"] }],
  sessionTargetKind: "isolated",
  sessionId: "",
  wakeMode: "now",
  payloadKind: "agentTurn",
  payloadText: "",
  payloadModel: "",
  payloadThinking: "",
  timeoutSeconds: "",
  deliveryMode: "none",
  deliveryChannel: "",
  deliveryTo: "",
  deliveryBestEffort: false,
  deliverWhenQuiet: true,
  failureAlertEnabled: false,
  failureAlertAfter: "3",
  failureAlertCooldownSeconds: "3600",
};

// ---------------------------------------------------------------------------
// Schedule formatting
// ---------------------------------------------------------------------------

const EVERY_UNITS: Record<string, number> = {
  seconds: 1_000,
  minutes: 60_000,
  hours: 3_600_000,
  days: 86_400_000,
};

export function formatSchedule(schedule: CronSchedule): string {
  switch (schedule.kind) {
    case "at": {
      const d = new Date(schedule.at);
      return isNaN(d.getTime()) ? `At ${schedule.at}` : `Once at ${d.toLocaleString()}`;
    }
    case "every": {
      const ms = schedule.everyMs;
      if (ms >= 86_400_000) return `Every ${Math.round(ms / 86_400_000)}d`;
      if (ms >= 3_600_000) return `Every ${Math.round(ms / 3_600_000)}h`;
      if (ms >= 60_000) return `Every ${Math.round(ms / 60_000)}m`;
      return `Every ${Math.round(ms / 1_000)}s`;
    }
    case "cron":
      return schedule.tz ? `${schedule.expr} (${schedule.tz})` : schedule.expr;
    case "times":
      return formatTimesSchedule(schedule);
  }
}

// --- Times schedules, in the browser's locale: "08:00 and 17:30, Mon – Fri".

/** 1 January 2024 was a Monday, so day N of that week is CRON_WEEKDAYS[N]. */
function weekdayDate(day: CronWeekday): Date {
  return new Date(Date.UTC(2024, 0, 1 + CRON_WEEKDAYS.indexOf(day)));
}

/** A weekday's short name in the given (default: the browser's) locale. */
export function formatWeekday(day: CronWeekday, locale?: string): string {
  return new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" }).format(weekdayDate(day));
}

export function formatTimeOfDay(time: string, locale?: string): string {
  const [hour, minute] = time.split(":").map(Number);
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return time;
  return new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", timeZone: "UTC" }).format(
    Date.UTC(2000, 0, 1, hour, minute),
  );
}

/** Weekdays as runs: three or more in a row read as a range ("Mon – Fri"). */
export function formatWeekdays(days: CronWeekday[], locale?: string): string {
  const chosen = new Set(days);
  const parts: string[] = [];
  let run: CronWeekday[] = [];
  const range = new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" });
  const close = () => {
    const first = run[0];
    const last = run[run.length - 1];
    if (first && last && run.length >= 3) {
      parts.push(range.formatRange(weekdayDate(first), weekdayDate(last)));
    } else {
      parts.push(...run.map((day) => formatWeekday(day, locale)));
    }
    run = [];
  };
  for (const day of CRON_WEEKDAYS) {
    if (chosen.has(day)) run.push(day);
    else if (run.length) close();
  }
  if (run.length) close();
  return new Intl.ListFormat(locale, { type: "conjunction" }).format(parts);
}

/**
 * "Mon 14:00 and 16:00; Thu 13:00 and 20:00 (Europe/London)", one clause per
 * rule; a rule for every day is its times alone.
 */
export function formatTimesSchedule(
  schedule: Extract<CronSchedule, { kind: "times" }>,
  locale?: string,
): string {
  const list = new Intl.ListFormat(locale, { type: "conjunction" });
  const base = schedule.rules
    .map((rule) => {
      const times = list.format(rule.times.map((time) => formatTimeOfDay(time, locale)));
      return rule.days?.length ? `${formatWeekdays(rule.days, locale)} ${times}` : times;
    })
    .join("; ");
  return schedule.tz ? `${base} (${schedule.tz})` : base;
}

const TIME_OF_DAY_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;

/** The times the Times tab holds, as the runtime stores them: padded, unique, sorted. */
function canonicalTimes(times: string[]): string[] {
  const padded = times.map((time) => {
    const trimmed = time.trim();
    return /^\d:\d{2}$/.test(trimmed) ? `0${trimmed}` : trimmed;
  });
  return [...new Set(padded.filter(Boolean))].sort();
}

/** The Times tab's weekdays as the runtime stores them: week order, none for every day. */
function canonicalDays(days: CronWeekday[]): CronWeekday[] | undefined {
  const chosen = new Set(days);
  const ordered = CRON_WEEKDAYS.filter((day) => chosen.has(day));
  return ordered.length === CRON_WEEKDAYS.length ? undefined : ordered;
}

/** The time a new row starts at: the first whole hour after the latest one listed that is free. */
export function suggestNextTime(times: string[]): string {
  const taken = new Set(canonicalTimes(times));
  const latest = [...taken].filter((time) => TIME_OF_DAY_RE.test(time)).pop();
  const start = latest ? Number(latest.slice(0, 2)) + 1 : 8;
  for (let offset = 0; offset < 24; offset += 1) {
    const candidate = `${String((start + offset) % 24).padStart(2, "0")}:00`;
    if (!taken.has(candidate)) return candidate;
  }
  return "12:00";
}

function timesScheduleOf(form: CronFormState): Extract<CronSchedule, { kind: "times" }> {
  const seen = new Set<string>();
  const rules: CronTimesRule[] = [];
  for (const row of form.timesRules) {
    const days = canonicalDays(row.days);
    const rule: CronTimesRule = { ...(days ? { days } : {}), times: canonicalTimes(row.times) };
    // An exact repeat of a row adds nothing, as the runtime also reads it.
    const key = JSON.stringify(rule);
    if (!seen.has(key)) {
      seen.add(key);
      rules.push(rule);
    }
  }
  const tz = form.cronTz.trim();
  return { kind: "times", rules, ...(tz ? { tz } : {}) };
}

export function formatSessionTarget(target: CronSessionTarget): string {
  if (target === "main") return "main";
  if (target === "isolated") return "isolated";
  if (target === "current") return "current chat";
  return "saved session"; // session:<id>
}

export function formatNextRun(ms?: number): string {
  if (!ms) return "—";
  const d = new Date(ms);
  const now = Date.now();
  const diffMs = ms - now;
  if (diffMs <= 0) return "Overdue";
  if (diffMs < 60_000) return "< 1m";
  if (diffMs < 3_600_000) return `in ${Math.round(diffMs / 60_000)}m`;
  if (diffMs < 86_400_000) return `in ${Math.round(diffMs / 3_600_000)}h`;
  return d.toLocaleDateString();
}

export function formatDuration(ms?: number): string {
  if (ms == null) return "—";
  if (ms < 1_000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  return `${(ms / 60_000).toFixed(1)}m`;
}

export function formatTimestamp(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const dayMs = d.getTime() - today.getTime();
  const time = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  if (dayMs >= 0 && dayMs < 86_400_000) return time;
  if (dayMs >= -86_400_000 && dayMs < 0) return `Yesterday ${time}`;
  return `${d.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${time}`;
}

// --- Intelligent time display: relative ("in 5 min" / "2 min ago") + the local
// clock, so the operator can see at a glance when something will or did happen.

/** Relative, signed: "in 5 min", "2 min ago", "in 3 h", "yesterday", "in 2 days". */
export function formatRelative(ms?: number): string {
  if (!ms) return "—";
  const diff = ms - Date.now();
  const abs = Math.abs(diff);
  const future = diff > 0;
  if (abs < 45_000) return future ? "in a few seconds" : "just now";
  let unit: string;
  if (abs < 3_600_000) {
    unit = `${Math.round(abs / 60_000)} min`;
  } else if (abs < 86_400_000) {
    unit = `${Math.round(abs / 3_600_000)} h`;
  } else {
    const d = Math.round(abs / 86_400_000);
    if (d === 1) return future ? "tomorrow" : "yesterday";
    unit = `${d} days`;
  }
  return future ? `in ${unit}` : `${unit} ago`;
}

/** Compact local clock: "14:30" today, "25 Jun 14:30" otherwise. */
export function formatClock(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const time = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  if (sameDay) return time;
  return `${d.toLocaleDateString(undefined, { day: "numeric", month: "short" })} ${time}`;
}

/** Full local date + time for a hover tooltip: "Wed, 25 Jun 2026, 14:30". */
export function formatAbsolute(ms: number): string {
  return new Date(ms).toLocaleString(undefined, {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export type CronFieldErrors = Partial<Record<string, string>>;

export function validateForm(form: CronFormState): CronFieldErrors {
  const errors: CronFieldErrors = {};
  if (!form.name.trim()) errors.name = "Name is required";
  if (form.scheduleKind === "at") {
    if (!form.scheduleAt || isNaN(Date.parse(form.scheduleAt))) {
      errors.scheduleAt = "Valid date/time is required";
    }
  } else if (form.scheduleKind === "every") {
    const amount = Number(form.everyAmount);
    if (!amount || amount <= 0) errors.everyAmount = "Must be greater than 0";
  } else if (form.scheduleKind === "times") {
    if (form.timesRules.length === 0) errors.timesRules = "Add at least one rule";
    else if (form.timesRules.length > CRON_TIMES_RULES_MAX) errors.timesRules = `At most ${CRON_TIMES_RULES_MAX} rules`;
    form.timesRules.forEach((row, index) => {
      const times = canonicalTimes(row.times);
      if (times.length === 0) errors[`timesRules.${index}.times`] = "Add at least one time";
      else if (times.some((time) => !TIME_OF_DAY_RE.test(time))) {
        errors[`timesRules.${index}.times`] = "Enter each time as hours and minutes";
      } else if (times.length > CRON_TIMES_MAX) errors[`timesRules.${index}.times`] = `At most ${CRON_TIMES_MAX} times`;
      if (row.days.length === 0) errors[`timesRules.${index}.days`] = "Pick at least one day";
    });
  } else {
    if (!form.cronExpr.trim()) errors.cronExpr = "Cron expression is required";
  }
  if (form.sessionTargetKind === "session" && !form.sessionId.trim()) {
    errors.sessionId = "Session id is required for a saved session";
  }
  if (!form.payloadText.trim()) {
    errors.payloadText = form.payloadKind === "systemEvent"
      ? "System event text is required"
      : "Agent message is required";
  }
  if (form.deliveryMode === "webhook" && !form.deliveryTo.trim()) {
    errors.deliveryTo = "Webhook URL is required";
  }
  if (form.timeoutSeconds.trim()) {
    const t = Number(form.timeoutSeconds);
    if (isNaN(t) || t <= 0) errors.timeoutSeconds = "Must be a positive number";
  }
  return errors;
}

export function hasErrors(errors: CronFieldErrors): boolean {
  return Object.keys(errors).length > 0;
}

/**
 * Whether a form announces its result with no channel chosen, which is what the templates that announce (Morning
 * briefing, Nightly report, Weekly digest) start as. That is allowed: the runtime keeps the result in the job's run
 * history, so `CronJobForm` says so beside the channel field instead of asking for a channel.
 */
export function announceHasNoChannel(form: Pick<CronFormState, "deliveryMode" | "deliveryChannel">): boolean {
  return form.deliveryMode === "announce" && !form.deliveryChannel.trim();
}

/**
 * The chat a job can post its answers into: the one it was made in, or the one
 * its chat delivery already names. A job made on this page has none, so the
 * form offers "This chat" only when editing a job an agent made in a chat.
 */
export function chatDeliveryTarget(job: Pick<CronJob, "sessionKey" | "delivery" | "sessionTarget"> | null | undefined): string | undefined {
  if (!job || job.sessionTarget !== "isolated") return undefined;
  const recorded = job.delivery?.mode === "chat" ? job.delivery.sessionKey?.trim() : undefined;
  return recorded || job.sessionKey?.trim() || undefined;
}

// ---------------------------------------------------------------------------
// Form <-> API conversion
// ---------------------------------------------------------------------------

export type CronCreatePayload = {
  name: string;
  description?: string;
  agentId?: string;
  deleteAfterRun?: boolean;
  enabled: boolean;
  schedule: CronSchedule;
  sessionTarget: CronSessionTarget;
  wakeMode: CronWakeMode;
  payload: CronPayload;
  delivery?: CronDelivery;
  failureAlert?: CronFailureAlert;
};

export function formToCreatePayload(form: CronFormState): CronCreatePayload {
  let schedule: CronSchedule;
  if (form.scheduleKind === "at") {
    schedule = { kind: "at", at: new Date(form.scheduleAt).toISOString() };
  } else if (form.scheduleKind === "every") {
    schedule = { kind: "every", everyMs: everyMsOf(form) };
  } else if (form.scheduleKind === "times") {
    schedule = timesScheduleOf(form);
  } else {
    schedule = { kind: "cron", expr: form.cronExpr.trim() };
    const tz = form.cronTz.trim();
    if (tz) schedule.tz = tz;
  }

  let payload: CronPayload;
  if (form.payloadKind === "systemEvent") {
    payload = { kind: "systemEvent", text: form.payloadText.trim() };
  } else {
    payload = { kind: "agentTurn", message: form.payloadText.trim() };
    if (form.payloadModel) payload.model = form.payloadModel;
    if (form.payloadThinking) payload.thinking = form.payloadThinking;
    if (form.timeoutSeconds) payload.timeoutSeconds = Number(form.timeoutSeconds);
  }

  const sessionTarget: CronSessionTarget =
    form.sessionTargetKind === "session"
      ? `session:${form.sessionId.trim()}`
      : form.sessionTargetKind;

  const result: CronCreatePayload = {
    name: form.name.trim(),
    schedule,
    sessionTarget,
    wakeMode: form.wakeMode,
    payload,
    enabled: form.enabled,
  };

  if (form.description.trim()) result.description = form.description.trim();
  if (form.agentId) result.agentId = form.agentId;
  if (form.deleteAfterRun) result.deleteAfterRun = true;

  if (form.deliveryMode !== "none") {
    const delivery: CronDelivery = { mode: form.deliveryMode };
    // A chat delivery names no channel and no key: the runtime posts into the
    // job's own chat and refuses any other.
    if (form.deliveryMode !== "chat") {
      if (form.deliveryTo) delivery.to = form.deliveryTo;
      if (form.deliveryChannel) delivery.channel = form.deliveryChannel;
    }
    if (form.deliveryBestEffort) delivery.bestEffort = true;
    // Only persisted when turned off: delivering quiet runs is the default.
    if (!form.deliverWhenQuiet) delivery.deliverWhenQuiet = false;
    result.delivery = delivery;
  }

  if (form.failureAlertEnabled) {
    const failureAlert: CronFailureAlert = {};
    if (form.failureAlertAfter) failureAlert.after = Number(form.failureAlertAfter);
    if (form.failureAlertCooldownSeconds) {
      failureAlert.cooldownMs = Number(form.failureAlertCooldownSeconds) * 1000;
    }
    result.failureAlert = failureAlert;
  }

  return result;
}

const pad2 = (value: number) => String(value).padStart(2, "0");

/**
 * A stored one-shot time (an ISO instant) as a `datetime-local` input shows it:
 * `YYYY-MM-DDTHH:mm` in the browser's local time. The input cannot show an ISO
 * string with a zone or milliseconds, so it stayed empty when a one-shot job
 * was opened for editing. Empty when the time cannot be read.
 */
export function isoToDatetimeLocal(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}` +
    `T${pad2(date.getHours())}:${pad2(date.getMinutes())}`
  );
}

function everyMsOf(form: CronFormState): number {
  return Number(form.everyAmount) * (EVERY_UNITS[form.everyUnit] ?? 60_000);
}

/** Did the operator change the schedule from what the job was opened with? */
function scheduleChanged(form: CronFormState, opened: CronFormState): boolean {
  if (form.scheduleKind !== opened.scheduleKind) return true;
  switch (form.scheduleKind) {
    case "at":
      return form.scheduleAt !== opened.scheduleAt;
    case "every":
      return everyMsOf(form) !== everyMsOf(opened);
    case "cron":
      return form.cronExpr.trim() !== opened.cronExpr.trim() || form.cronTz.trim() !== opened.cronTz.trim();
    case "times":
      // Compared as stored, so the same times in another order or the same
      // days re-ticked are not a change; moving a rule to another row is.
      return JSON.stringify(timesScheduleOf(form)) !== JSON.stringify(timesScheduleOf(opened));
  }
}

/**
 * The `cron.update` patch for an edited job.
 *
 * The schedule goes in only when the operator changed it. Re-sending an
 * unchanged one rewrote the job's schedule on every save: an interval lost
 * its anchor, a cron job with no timezone was given the browser's, and a
 * one-shot was re-armed at its minute-rounded time. An interval that stays an
 * interval keeps its anchor, so a changed period still counts from when it began.
 */
export function formToUpdatePatch(form: CronFormState, job: CronJob): Record<string, unknown> {
  const { schedule, ...rest } = formToCreatePayload(form);
  const patch: Record<string, unknown> = { ...rest };
  // "No delivery" sends no delivery on a new job, so an edit to it has to say
  // so: left out, the patch changed nothing and the job kept posting.
  if (form.deliveryMode === "none" && job.delivery && job.delivery.mode !== "none") {
    patch.delivery = { mode: "none" };
  }
  if (scheduleChanged(form, jobToFormState(job))) {
    patch.schedule =
      schedule.kind === "every" && job.schedule.kind === "every" && job.schedule.anchorMs !== undefined
        ? { ...schedule, anchorMs: job.schedule.anchorMs }
        : schedule;
  }
  return patch;
}

/**
 * The form for a copy of a saved job, to be created as a new one: everything
 * the job has, under a "Copy of" name. The schedule is the job's own, timezone
 * included (or its absence), so the copy runs when the original does.
 */
export function cloneJobToFormState(job: CronJob): CronFormState {
  const form: CronFormState = { ...jobToFormState(job), name: `Copy of ${job.name}` };
  // A copy made on this page has no chat of its own to post into.
  if (form.deliveryMode === "chat") form.deliveryMode = "none";
  return form;
}

export function jobToFormState(job: CronJob): CronFormState {
  const form: CronFormState = { ...DEFAULT_FORM };
  form.name = job.name;
  form.description = job.description ?? "";
  form.agentId = job.agentId ?? "";
  form.enabled = job.enabled;
  form.deleteAfterRun = job.deleteAfterRun ?? false;

  // Schedule
  if (job.schedule.kind === "at") {
    form.scheduleKind = "at";
    form.scheduleAt = isoToDatetimeLocal(job.schedule.at);
  } else if (job.schedule.kind === "every") {
    form.scheduleKind = "every";
    const ms = job.schedule.everyMs;
    if (ms >= 86_400_000 && ms % 86_400_000 === 0) {
      form.everyAmount = String(ms / 86_400_000);
      form.everyUnit = "days";
    } else if (ms >= 3_600_000 && ms % 3_600_000 === 0) {
      form.everyAmount = String(ms / 3_600_000);
      form.everyUnit = "hours";
    } else if (ms >= 60_000 && ms % 60_000 === 0) {
      form.everyAmount = String(ms / 60_000);
      form.everyUnit = "minutes";
    } else {
      form.everyAmount = String(ms / 1_000);
      form.everyUnit = "seconds";
    }
  } else if (job.schedule.kind === "times") {
    form.scheduleKind = "times";
    form.timesRules = job.schedule.rules.map((rule) => ({
      days: rule.days?.length ? [...rule.days] : [...CRON_WEEKDAYS],
      times: [...rule.times],
    }));
    // As for cron: no timezone of its own means the runtime's, left empty.
    form.cronTz = job.schedule.tz ?? "";
  } else {
    form.scheduleKind = "cron";
    form.cronExpr = job.schedule.expr;
    // No timezone of its own means the runtime's: the field stays empty and
    // shows the runtime's timezone as its placeholder, and a save leaves it so.
    form.cronTz = job.schedule.tz ?? "";
  }

  if (
    job.sessionTarget === "main" ||
    job.sessionTarget === "isolated" ||
    job.sessionTarget === "current"
  ) {
    form.sessionTargetKind = job.sessionTarget;
    form.sessionId = "";
  } else if (typeof job.sessionTarget === "string" && job.sessionTarget.startsWith("session:")) {
    form.sessionTargetKind = "session";
    form.sessionId = job.sessionTarget.slice("session:".length);
  } else {
    form.sessionTargetKind = "isolated";
    form.sessionId = "";
  }
  form.wakeMode = job.wakeMode;

  // Payload
  if (job.payload.kind === "systemEvent") {
    form.payloadKind = "systemEvent";
    form.payloadText = job.payload.text;
  } else if (job.payload.kind === "agentTurn") {
    form.payloadKind = "agentTurn";
    form.payloadText = job.payload.message;
    form.payloadModel = job.payload.model ?? "";
    form.payloadThinking = job.payload.thinking ?? "";
    form.timeoutSeconds = job.payload.timeoutSeconds ? String(job.payload.timeoutSeconds) : "";
  } else {
    // Timer jobs are intentionally read-only in the Scheduled Tasks form.
    form.payloadKind = "systemEvent";
    form.payloadText = job.payload.uiMessage;
  }

  // Delivery
  if (job.delivery) {
    form.deliveryMode = job.delivery.mode;
    form.deliveryChannel = (job.delivery.channel as string) ?? "";
    form.deliveryTo = job.delivery.to ?? "";
    form.deliveryBestEffort = job.delivery.bestEffort ?? false;
    form.deliverWhenQuiet = job.delivery.deliverWhenQuiet ?? true;
  }

  // Failure alert
  if (job.failureAlert) {
    form.failureAlertEnabled = true;
    form.failureAlertAfter = job.failureAlert.after ? String(job.failureAlert.after) : "3";
    form.failureAlertCooldownSeconds = job.failureAlert.cooldownMs
      ? String(job.failureAlert.cooldownMs / 1000)
      : "3600";
  }

  return form;
}

// ---------------------------------------------------------------------------
// Template presets
// ---------------------------------------------------------------------------

export type CronPreset = {
  id: string;
  label: string;
  description: string;
  icon: string;
  form: Partial<CronFormState>;
};

export const PRESETS: CronPreset[] = [
  {
    id: "morning-briefing",
    label: "Morning briefing",
    description: "Daily summary from your agent at a set time",
    icon: "sunrise",
    form: {
      name: "Morning briefing",
      scheduleKind: "cron",
      cronExpr: "0 7 * * *",
      sessionTargetKind: "isolated",
      wakeMode: "now",
      payloadKind: "agentTurn",
      payloadText: "Give me a morning briefing. Summarise any overnight activity, pending tasks, and what I should focus on today.",
      deliveryMode: "announce",
    },
  },
  {
    id: "periodic-check",
    label: "Periodic health check",
    description: "Regular system or workspace check on an interval",
    icon: "heartPulse",
    form: {
      name: "Health check",
      scheduleKind: "every",
      everyAmount: "30",
      everyUnit: "minutes",
      sessionTargetKind: "main",
      wakeMode: "next-sentry",
      payloadKind: "systemEvent",
      payloadText: "Run your periodic health check. Report any anomalies.",
    },
  },
  {
    id: "one-shot-reminder",
    label: "One-shot reminder",
    description: "A single timed reminder that deletes itself after firing",
    icon: "bellRing",
    form: {
      name: "Reminder",
      scheduleKind: "at",
      scheduleAt: "",
      deleteAfterRun: true,
      sessionTargetKind: "main",
      wakeMode: "now",
      payloadKind: "systemEvent",
      payloadText: "",
    },
  },
  {
    id: "nightly-report",
    label: "Nightly report",
    description: "End-of-day report delivered to a channel",
    icon: "moon",
    form: {
      name: "Nightly report",
      scheduleKind: "cron",
      cronExpr: "0 22 * * *",
      sessionTargetKind: "isolated",
      wakeMode: "now",
      payloadKind: "agentTurn",
      payloadText: "Generate an end-of-day report. Summarise what was accomplished today, any blockers, and priorities for tomorrow.",
      deliveryMode: "announce",
    },
  },
  {
    id: "weekly-digest",
    label: "Weekly digest",
    description: "Weekly summary of activity and progress",
    icon: "calendarDays",
    form: {
      name: "Weekly digest",
      scheduleKind: "cron",
      cronExpr: "0 9 * * 1",
      sessionTargetKind: "isolated",
      wakeMode: "now",
      payloadKind: "agentTurn",
      payloadText: "Generate a weekly digest. Cover key accomplishments, metrics, outstanding items, and the plan for the coming week.",
      deliveryMode: "announce",
    },
  },
];
