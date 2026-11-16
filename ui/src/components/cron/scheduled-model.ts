// The Scheduled pages' pure model: how a job reads in a row and on its own
// page, the schedule in plain words, the strip of recent outcomes, and how
// the list groups and sorts. No React and no runtime here, so every rule is
// testable (ui/src/test/cron-scheduled-model.test.ts).
//
// The bar of a running job and the words around it come from the Dashboard's
// own model (`viewLiveRun`), so a scheduled run reads the same on both pages.

import { viewLiveRun, type RunOutcome, type RunTone, type RunView } from "@/components/dashboard/run-rows";
import { formatRelative, formatRuntime } from "@/lib/automations";
import {
  CRON_WEEKDAYS,
  formatTimeOfDay,
  formatTimesSchedule,
  formatWeekdays,
  type CronJob,
  type CronRunLogEntry,
  type CronRunStatus,
  type CronSchedule,
  type CronSessionTarget,
  type CronWeekday,
} from "./cron-utils";

// ---------------------------------------------------------------------------
// Small text helpers
// ---------------------------------------------------------------------------

/** The first non-empty line of a text, trimmed. */
export function firstLine(text: string | null | undefined): string | undefined {
  if (!text) return undefined;
  return text.split("\n").map((line) => line.trim()).find(Boolean);
}

/** "in 12m", "in 3h 5m", "in 2d"; "due now" once the time has passed. */
export function formatUntil(ms: number, nowMs: number): string {
  const diff = ms - nowMs;
  if (diff <= 0) return "due now";
  if (diff < 60_000) return "in <1m";
  const mins = Math.ceil(diff / 60_000);
  if (mins < 60) return `in ${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return mins % 60 ? `in ${hours}h ${mins % 60}m` : `in ${hours}h`;
  return `in ${Math.round(hours / 24)}d`;
}

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/**
 * The local clock with the day when it is not today: "07:00", "Tomorrow
 * 07:00", "Wed 07:00" within the week, "14 Oct 07:00" further out.
 */
export function formatWhen(ms: number, nowMs: number, locale?: string): string {
  const date = new Date(ms);
  const now = new Date(nowMs);
  const time = date.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  if (sameDay(date, now)) return time;
  const dayDiff = Math.round(
    (new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
      - new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()) / 86_400_000,
  );
  if (dayDiff === 1 || dayDiff === -1) {
    const word = new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(dayDiff, "day");
    return `${word.charAt(0).toUpperCase()}${word.slice(1)} ${time}`;
  }
  if (dayDiff > 1 && dayDiff < 7) {
    return `${date.toLocaleDateString(locale, { weekday: "short" })} ${time}`;
  }
  return `${date.toLocaleDateString(locale, { day: "numeric", month: "short" })} ${time}`;
}

// ---------------------------------------------------------------------------
// The schedule in words
// ---------------------------------------------------------------------------

const CRON_DAY_NAMES: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
/** Cron's day numbers, Sunday 0 (and 7), as the runtime's weekday names. */
const CRON_DAY_BY_NUMBER: CronWeekday[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

function isPlainNumber(field: string, min: number, max: number): boolean {
  if (!/^\d+$/.test(field)) return false;
  const value = Number(field);
  return value >= min && value <= max;
}

/** A list of plain numbers ("7", "7,19"), or null when the field is anything else. */
function numberList(field: string, min: number, max: number): number[] | null {
  const parts = field.split(",");
  if (!parts.every((part) => isPlainNumber(part, min, max))) return null;
  return [...new Set(parts.map(Number))].sort((a, b) => a - b);
}

/** A day-of-week field ("1-5", "MON,WED", "0") as weekdays, or null. */
function cronWeekdays(field: string): CronWeekday[] | null {
  const chosen = new Set<CronWeekday>();
  if (field === "*") return [...CRON_WEEKDAYS];
  // 0 to 7, where both 0 and 7 are Sunday, or a three-letter name.
  const toNumber = (value: string): number | null => {
    if (/^\d$/.test(value)) return Number(value) <= 7 ? Number(value) : null;
    return CRON_DAY_NAMES[value] ?? null;
  };
  for (const part of field.toLowerCase().split(",")) {
    const range = part.split("-");
    const start = toNumber(range[0]);
    const end = range.length === 2 ? toNumber(range[1]) : start;
    if (range.length > 2 || start === null || end === null) return null;
    // "1-5" walks forward; "5-1" wraps past Saturday.
    const span = end >= start ? end - start : end + 7 - start;
    for (let step = 0; step <= span; step += 1) chosen.add(CRON_DAY_BY_NUMBER[(start + step) % 7]);
  }
  return CRON_WEEKDAYS.filter((day) => chosen.has(day));
}

function clock(hour: number, minute: number, locale?: string): string {
  return formatTimeOfDay(`${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`, locale);
}

function plural(count: number, unit: string): string {
  return count === 1 ? `Every ${unit}` : `Every ${count} ${unit}s`;
}

/**
 * The common five-field cron shapes in plain words, or null for anything
 * else, which the caller shows as the expression itself. Seconds fields,
 * month restrictions and mixed day-of-month with weekday stay as written.
 */
export function describeCron(expr: string, locale?: string): string | null {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [minute, hour, dom, month, dow] = fields;
  if (month !== "*") return null;

  const everyDay = dom === "*" && dow === "*";
  if (everyDay && hour === "*") {
    if (minute === "*") return "Every minute";
    const step = /^\*\/(\d+)$/.exec(minute);
    if (step) return plural(Number(step[1]), "minute");
    if (isPlainNumber(minute, 0, 59)) return Number(minute) === 0 ? "Every hour" : `Every hour at :${minute.padStart(2, "0")}`;
    return null;
  }

  const hourStep = /^\*\/(\d+)$/.exec(hour);
  if (everyDay && hourStep && isPlainNumber(minute, 0, 59)) {
    const base = plural(Number(hourStep[1]), "hour");
    return Number(minute) === 0 ? base : `${base} at :${minute.padStart(2, "0")}`;
  }

  const minutes = numberList(minute, 0, 59);
  const hours = numberList(hour, 0, 23);
  if (!minutes || !hours || minutes.length * hours.length > 6) return null;
  const times = hours.flatMap((h) => minutes.map((m) => clock(h, m, locale)));
  const timeText = new Intl.ListFormat(locale, { type: "conjunction" }).format(times);

  if (everyDay) return `Every day at ${timeText}`;
  if (dom === "*") {
    const days = cronWeekdays(dow);
    if (!days || days.length === 0) return null;
    if (days.length === 7) return `Every day at ${timeText}`;
    return `${formatWeekdays(days, locale)} at ${timeText}`;
  }
  if (dow === "*") {
    const dates = numberList(dom, 1, 31);
    if (!dates) return null;
    const list = new Intl.ListFormat(locale, { type: "conjunction" }).format(dates.map(String));
    return `Monthly on day ${list} at ${timeText}`;
  }
  return null;
}

function describeInterval(everyMs: number): string {
  const units: Array<[number, string]> = [
    [86_400_000, "day"],
    [3_600_000, "hour"],
    [60_000, "minute"],
    [1_000, "second"],
  ];
  for (const [size, unit] of units) {
    if (everyMs >= size && everyMs % size === 0) return plural(everyMs / size, unit);
  }
  return plural(Math.max(1, Math.round(everyMs / 1_000)), "second");
}

/** The schedule as a person says it, without its timezone ("Every day at 07:00"). */
export function describeSchedule(schedule: CronSchedule, locale?: string): string {
  switch (schedule.kind) {
    case "at": {
      const date = new Date(schedule.at);
      if (Number.isNaN(date.getTime())) return `Once at ${schedule.at}`;
      const day = date.toLocaleDateString(locale, { weekday: "short", day: "numeric", month: "short" });
      const time = date.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
      return `Once, ${day} at ${time}`;
    }
    case "every":
      return describeInterval(schedule.everyMs);
    case "cron":
      return describeCron(schedule.expr, locale) ?? schedule.expr;
    case "times":
      return formatTimesSchedule({ ...schedule, tz: undefined }, locale);
  }
}

/** The schedule's own timezone, when it has one. */
export function scheduleTimezone(schedule: CronSchedule): string | undefined {
  return schedule.kind === "cron" || schedule.kind === "times" ? schedule.tz : undefined;
}

/** The browser's timezone, the one the page's clocks are in. */
export function browserTimezone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Outcomes and health
// ---------------------------------------------------------------------------

export function runOutcome(status: CronRunStatus | undefined): Exclude<RunOutcome, "stopped"> | null {
  if (status === "ok") return "done";
  if (status === "error") return "failed";
  if (status === "skipped") return "skipped";
  return null;
}

export const OUTCOME_WORD: Record<RunOutcome, string> = {
  done: "Done",
  failed: "Failed",
  stopped: "Stopped",
  skipped: "Skipped",
};

/** Each job's latest runs, oldest first, from a newest-first page of the run log. */
export function recentOutcomesByJob(entries: CronRunLogEntry[], max: number): Map<string, RunOutcome[]> {
  const newestFirst = new Map<string, RunOutcome[]>();
  for (const entry of entries) {
    const outcome = runOutcome(entry.status);
    if (!outcome) continue;
    const list = newestFirst.get(entry.jobId) ?? [];
    if (list.length >= max) continue;
    list.push(outcome);
    newestFirst.set(entry.jobId, list);
  }
  const oldestFirst = new Map<string, RunOutcome[]>();
  for (const [jobId, list] of newestFirst) oldestFirst.set(jobId, [...list].reverse());
  return oldestFirst;
}

/**
 * A job's strip: its runs from the log page, or, when none of them reached
 * that page, the one outcome its own state remembers.
 */
export function stripOutcomes(job: CronJob, fromLog: RunOutcome[] | undefined): RunOutcome[] {
  if (fromLog && fromLog.length > 0) return fromLog;
  const last = runOutcome(job.state.lastRunStatus ?? job.state.lastStatus);
  return last ? [last] : [];
}

export function outcomeCounts(outcomes: RunOutcome[]): { done: number; failed: number; skipped: number } {
  return {
    done: outcomes.filter((outcome) => outcome === "done").length,
    failed: outcomes.filter((outcome) => outcome === "failed").length,
    skipped: outcomes.filter((outcome) => outcome === "skipped").length,
  };
}

/** "Last 12 runs: 10 done, 2 failed", for the strip's accessible name and the facts. */
export function describeOutcomes(outcomes: RunOutcome[]): string {
  if (outcomes.length === 0) return "No runs yet";
  const counts = outcomeCounts(outcomes);
  const parts = [
    counts.done ? `${counts.done} done` : null,
    counts.failed ? `${counts.failed} failed` : null,
    counts.skipped ? `${counts.skipped} skipped` : null,
  ].filter(Boolean);
  const head = outcomes.length === 1 ? "Last run" : `Last ${outcomes.length} runs`;
  return `${head}: ${parts.join(", ")}`;
}

/** The run that a failing job's notice opens: its latest failure, from a newest-first page. */
export function latestFailure(entries: CronRunLogEntry[]): CronRunLogEntry | undefined {
  return entries.find((entry) => entry.status === "error");
}

/** One state per job, in order of precedence. */
export type JobHealth = "running" | "paused" | "failing" | "new" | "ok";

export function jobHealth(job: CronJob): JobHealth {
  if (job.state.runningAtMs) return "running";
  if (!job.enabled) return "paused";
  const last = job.state.lastRunStatus ?? job.state.lastStatus;
  if (last === "error" || (job.state.consecutiveErrors ?? 0) > 0) return "failing";
  if (!last) return "new";
  return "ok";
}

export function isTimerJob(job: CronJob): boolean {
  return job.payload.kind === "sessionInput";
}

export interface JobView {
  health: JobHealth;
  tone: RunTone;
  /** Right of the bar: the outcome or the state, in a word or three. */
  status: string;
  /** Left of the bar: the last result, the error, when it ran. */
  detail?: string;
  /** Only while running: the Dashboard's bar and words for it. */
  live?: RunView;
}

function lastRunDetail(job: CronJob, nowMs: number): string | undefined {
  const at = job.state.lastRunAtMs;
  if (!at) return undefined;
  const took = job.state.lastDurationMs != null ? ` · took ${formatRuntime(job.state.lastDurationMs)}` : "";
  const undelivered = job.state.lastDeliveryStatus === "not-delivered" ? " · not delivered" : "";
  return `Ran ${formatRelative(at, nowMs)}${took}${undelivered}`;
}

export function jobView(job: CronJob, nowMs: number): JobView {
  const health = jobHealth(job);
  switch (health) {
    case "running": {
      const live = viewLiveRun(
        {
          id: `cron:${job.id}`,
          kind: "cron",
          title: job.name,
          href: "",
          phase: "running",
          startedAtMs: job.state.runningAtMs,
          progress: job.state.lastDurationMs ? { typicalMs: job.state.lastDurationMs } : undefined,
        },
        nowMs,
      );
      return { health, tone: "running", status: live.status, detail: live.detail ?? "Running now", live };
    }
    case "paused": {
      const last = runOutcome(job.state.lastRunStatus ?? job.state.lastStatus);
      return {
        health,
        tone: "paused",
        status: "Paused",
        detail: last ? `${lastRunDetail(job, nowMs)} · ${OUTCOME_WORD[last].toLowerCase()}` : undefined,
      };
    }
    case "failing": {
      const errors = job.state.consecutiveErrors ?? 1;
      return {
        health,
        tone: "failed",
        status: errors > 1 ? `Failed ${errors} times in a row` : "Failed",
        detail: firstLine(job.state.lastError) ?? lastRunDetail(job, nowMs),
      };
    }
    case "new":
      return { health, tone: "queued", status: "No runs yet" };
    case "ok": {
      const last = runOutcome(job.state.lastRunStatus ?? job.state.lastStatus) ?? "done";
      return { health, tone: last, status: OUTCOME_WORD[last], detail: lastRunDetail(job, nowMs) };
    }
  }
}

/** The job's next run in a word ("in 12m") and its clock, or why it has none. */
export function nextRunView(job: CronJob, nowMs: number): { label: string; clock?: string; atMs?: number; quiet: boolean } {
  if (!job.enabled) return { label: "Paused", quiet: true };
  if (job.state.runningAtMs) return { label: "Running", quiet: false };
  const next = job.state.nextRunAtMs;
  if (!next) return { label: "–", quiet: true };
  return { label: formatUntil(next, nowMs), clock: formatWhen(next, nowMs), atMs: next, quiet: false };
}

// ---------------------------------------------------------------------------
// The list: filter, sort and group
// ---------------------------------------------------------------------------

export type ScheduledStatusFilter = "all" | "active" | "attention" | "paused";
export type ScheduledSort = "next" | "last" | "name";

export const STATUS_FILTERS: Array<{ value: ScheduledStatusFilter; label: string }> = [
  { value: "all", label: "All jobs" },
  { value: "active", label: "Active" },
  { value: "attention", label: "Needs attention" },
  { value: "paused", label: "Paused" },
];

export const SORTS: Array<{ value: ScheduledSort; label: string }> = [
  { value: "next", label: "Next run" },
  { value: "last", label: "Last run" },
  { value: "name", label: "Name" },
];

export function matchesStatus(job: CronJob, status: ScheduledStatusFilter): boolean {
  if (status === "active") return job.enabled;
  if (status === "paused") return !job.enabled;
  if (status === "attention") return jobHealth(job) === "failing";
  return true;
}

export function statusCounts(jobs: CronJob[]): Record<ScheduledStatusFilter, number> {
  return {
    all: jobs.length,
    active: jobs.filter((job) => matchesStatus(job, "active")).length,
    attention: jobs.filter((job) => matchesStatus(job, "attention")).length,
    paused: jobs.filter((job) => matchesStatus(job, "paused")).length,
  };
}

function compareJobs(sort: ScheduledSort): (a: CronJob, b: CronJob) => number {
  const byName = (a: CronJob, b: CronJob) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  if (sort === "name") return byName;
  if (sort === "last") {
    return (a, b) => (b.state.lastRunAtMs ?? 0) - (a.state.lastRunAtMs ?? 0) || byName(a, b);
  }
  return (a, b) => {
    const an = a.state.nextRunAtMs;
    const bn = b.state.nextRunAtMs;
    if (an != null && bn != null && an !== bn) return an - bn;
    if (an != null && bn == null) return -1;
    if (an == null && bn != null) return 1;
    return byName(a, b);
  };
}

export type JobGroupKey = "running" | "attention" | "upcoming" | "paused";

export interface JobGroup {
  key: JobGroupKey;
  label: string;
  jobs: CronJob[];
}

const GROUP_LABEL: Record<JobGroupKey, string> = {
  running: "Running now",
  attention: "Needs attention",
  upcoming: "Up next",
  paused: "Paused",
};

const GROUP_OF: Record<JobHealth, JobGroupKey> = {
  running: "running",
  failing: "attention",
  paused: "paused",
  new: "upcoming",
  ok: "upcoming",
};

/**
 * The list's groups, in reading order: running, needs attention, up next,
 * paused. Empty groups are left out; each group is sorted the same way.
 */
export function groupJobs(jobs: CronJob[], status: ScheduledStatusFilter, sort: ScheduledSort): JobGroup[] {
  const order: JobGroupKey[] = ["running", "attention", "upcoming", "paused"];
  const buckets = new Map<JobGroupKey, CronJob[]>(order.map((key) => [key, []]));
  for (const job of jobs) {
    if (!matchesStatus(job, status)) continue;
    buckets.get(GROUP_OF[jobHealth(job)])?.push(job);
  }
  const compare = compareJobs(sort);
  return order
    .map((key) => ({ key, label: GROUP_LABEL[key], jobs: [...(buckets.get(key) ?? [])].sort(compare) }))
    .filter((group) => group.jobs.length > 0);
}

/** The enabled job that runs soonest, for "Next: Daily summary in 12m". */
export function nextUp(jobs: CronJob[], nowMs: number): CronJob | null {
  let best: CronJob | null = null;
  for (const job of jobs) {
    const next = job.state.nextRunAtMs;
    if (!job.enabled || next == null || next < nowMs - 60_000) continue;
    if (!best || next < (best.state.nextRunAtMs ?? Infinity)) best = job;
  }
  return best;
}

// ---------------------------------------------------------------------------
// A job's page: what it does, where it runs, where its result goes
// ---------------------------------------------------------------------------

export function payloadText(job: CronJob): { label: string; text: string } {
  switch (job.payload.kind) {
    case "agentTurn":
      return { label: "Message to the agent", text: job.payload.message };
    case "systemEvent":
      return { label: "Note to the agent's main chat", text: job.payload.text };
    case "sessionInput":
      return { label: "Timer message", text: job.payload.uiMessage };
  }
}

export function sessionTargetWords(target: CronSessionTarget): string {
  if (target === "isolated") return "Its own session each run";
  if (target === "main") return "The agent's main chat";
  if (target === "current") return "The chat it was made in";
  return "A saved session";
}

export function deliveryWords(job: CronJob): string {
  const delivery = job.delivery;
  if (delivery?.mode === "announce") {
    const where = [delivery.channel, delivery.to].filter(Boolean).join(", ");
    return where ? `Posted to ${where}` : "Posted to its chat's channel";
  }
  if (delivery?.mode === "webhook") return "Sent to a webhook";
  if (delivery?.mode === "chat") return "Posted into the chat it was made in";
  return "Kept in its run history";
}

export function failureWords(job: CronJob): string {
  if (job.failureAlert === false) return "No notice";
  if (job.failureAlert) {
    const after = job.failureAlert.after ?? 1;
    const where = job.failureAlert.channel ? ` on ${job.failureAlert.channel}` : "";
    return `A notice in its chat, and an alert${where} after ${after} ${after === 1 ? "failure" : "failures"} in a row`;
  }
  return "A notice in its chat";
}
