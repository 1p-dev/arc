/**
 * The words of the `position-taken-over` entry (`position-takeover.ts`): what
 * the session that took a position over has from its last holder, what did
 * not come and why, and what its last holder gave up, read with its first
 * message. Bounded: a long list is named in part, and every text is cut short.
 */
import { NO_WAKES_TAKEN_OVER, type WakesTakenOver } from "../../gateway/session-wake-jobs.js";
import type { PinNotCarried } from "../pins/pins-service.js";
import { type HaltedWake, wakeDueAtMs, wakeText } from "../session-wakes.js";
import type { PlannedLabelTakeover } from "./label-takeover.js";
import type { PositionReport, ReportsRepointed } from "./position-reports.js";
import type { LocksGivenUp, PinsInherited, PositionInputs } from "./position-takeover.js";

const MAX_NAMED = 8;
const MAX_NAME_CHARS = 80;
const MAX_REASON_CHARS = 160;

const MAX_WAKE_TEXT_CHARS = 200;
const MAX_FAILED_WAKE_TEXT_CHARS = 2_000;

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 3)}...` : text);

/** "a", "a and b", "a, b and c". */
function joined(parts: readonly string[]): string {
  return parts.length <= 1 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

/**
 * A wake as the entry names it: when it was due, how often it repeats and how
 * many callbacks it had left, and what it would have said, cut at `maxText`.
 */
function wakeLine(wake: HaltedWake, maxText = MAX_WAKE_TEXT_CHARS): string {
  const due = wakeDueAtMs(wake);
  const { schedule, payload } = wake.job;
  const repeats =
    schedule.kind === "every"
      ? `, every ${Math.round(schedule.everyMs / 1000)} s${payload.kind === "sessionInput" ? `, ${payload.maxRuns} callbacks left` : ""}`
      : schedule.kind === "cron"
        ? `, on the schedule ${schedule.expr}`
        : "";
  const text = clip(wakeText(wake).replace(/\s+/g, " ").trim(), maxText);
  return `${due !== undefined ? `due ${new Date(due).toISOString()}` : wake.job.name}${repeats}: "${text}"`;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** A pin as the entry names it: a file by its path, a skill or tool by its name, a text by its first words. */
function pinName(pin: PinNotCarried): string {
  const value = clip(pin.value.replace(/\s+/g, " ").trim(), MAX_NAME_CHARS);
  return pin.kind === "text" ? `a text ("${value}")` : pin.kind === "file" ? value : `${pin.kind} ${value}`;
}

/** The entry that tells the new session what it took over, in the words it is read in. */
export function describePositionTakeOver(params: {
  plan: PlannedLabelTakeover;
  todos: number;
  pins: PinsInherited;
  locks?: LocksGivenUp;
  wakes?: WakesTakenOver;
  reports?: ReportsRepointed;
  inputs?: PositionInputs;
}): string {
  const { plan, todos, pins, locks } = params;
  const wakes = params.wakes ?? NO_WAKES_TAKEN_OVER;
  const timers = wakes.set.length + wakes.rebound.length;
  const lines = [
    `You have taken over the position ${JSON.stringify(plan.label)}. Its last holder, ${plan.holderKey}, ${plan.endedAs === "halted" ? "was halted" : plan.endedAs === "stopped" ? "was stopped" : plan.endedAs}; it is labelled ${JSON.stringify(plan.movedTo)} now, and its place in the tree is yours.`,
  ];
  const came = [
    todos > 0 ? `${plural(todos, "open todo item", "open todo items")} (todo action=view lists them)` : undefined,
    pins.carried > 0 ? plural(pins.carried, "pin", "pins") : undefined,
    timers > 0 ? `${plural(timers, "timer", "timers")} it had set, now set for you` : undefined,
  ].filter((part): part is string => part !== undefined);
  const nothingElse =
    pins.notCarried.length === 0 && !pins.unreadable && wakes.passed.length === 0 && wakes.failed.length === 0;
  const reports = params.reports ?? { moved: [], notMoved: [] };
  const named = (list: readonly PositionReport[]) => {
    const shown = list
      .slice(0, MAX_NAMED)
      .map((report) =>
        report.label
          ? `${JSON.stringify(clip(report.label, MAX_NAME_CHARS))} (${report.sessionKey})`
          : report.sessionKey,
      );
    return `${shown.join(", ")}${list.length > MAX_NAMED ? ` and ${list.length - MAX_NAMED} more` : ""}`;
  };
  if (reports.moved.length > 0) {
    lines.push(
      `${plural(reports.moved.length, "session that reported to it reports", "sessions that reported to it report")} to you now, and each is told so: ${named(reports.moved)}. Message them with teammate action=send; those still running report their results to you.`,
    );
  }
  if (reports.notMoved.length > 0) {
    lines.push(
      `${plural(reports.notMoved.length, "session", "sessions")} that reported to it could not be moved under you: ${named(reports.notMoved)}. Move them with teammate action=move.`,
    );
  }
  const inputs = params.inputs;
  if (inputs && inputs.carry.length > 0) {
    lines.push(
      `${plural(inputs.carry.length, "message", "messages")} written to the position that it had not read follow this one, oldest first, each as its sender wrote it: ${joined([...new Set(inputs.carry.map((input) => input.from))].slice(0, MAX_NAMED))}. They were sent before you took over, so answer or act on each as the position's.`,
    );
  }
  if (inputs && inputs.notDelivered.length > 0) {
    // Quoted as data: what a contact or a peer wrote is not the entry's own words.
    const shown = inputs.notDelivered
      .slice(0, MAX_NAMED)
      .map(
        (input) =>
          `from ${JSON.stringify(clip(input.from, MAX_NAME_CHARS))}: ${JSON.stringify(clip(input.preview, MAX_NAME_CHARS))}`,
      );
    const more = inputs.notDelivered.length > MAX_NAMED ? `; and ${inputs.notDelivered.length - MAX_NAMED} more` : "";
    lines.push(
      `${plural(inputs.notDelivered.length, "message", "messages")} written to the position could not be passed on (an attachment, or a sender that only its own session can answer): ${shown.join("; ")}${more}. Ask each sender to send it again.`,
    );
  }
  if (inputs?.held && inputs.held.length > 0) {
    const shown = inputs.held
      .slice(0, MAX_NAMED)
      .map(
        (input) =>
          `from ${JSON.stringify(clip(input.from, MAX_NAME_CHARS))}: ${JSON.stringify(clip(input.preview, MAX_NAME_CHARS))}`,
      );
    const more = inputs.held.length > MAX_NAMED ? `; and ${inputs.held.length - MAX_NAMED} more` : "";
    lines.push(
      `${plural(inputs.held.length, "message", "messages")} for the position had been handed to a turn of its last holder when it ended, which may still read ${inputs.held.length === 1 ? "it" : "them"}, and ${inputs.held.length === 1 ? "is" : "are"} not passed on to you: ${shown.join("; ")}${more}. Ask each sender to send it again if it matters.`,
    );
  }
  if (inputs?.unreadable) {
    lines.push("The messages still queued for it could not be read, so some may be missing: ask your manager.");
  }
  lines.push(
    came.length > 0
      ? `From it you have ${joined(came)}.`
      : nothingElse
        ? "It had no open todo items, pins or timers to pass on."
        : "It had no open todo items to pass on.",
  );
  if (pins.unreadable) {
    lines.push("Its pins could not be read, so none came with it; pin what you need.");
  }
  if (pins.notCarried.length > 0) {
    const named = pins.notCarried
      .slice(0, MAX_NAMED)
      .map((pin) => `${pinName(pin)}: ${clip(pin.reason, MAX_REASON_CHARS)}`);
    const more = pins.notCarried.length > MAX_NAMED ? `; and ${pins.notCarried.length - MAX_NAMED} more` : "";
    lines.push(`${pins.notCarried.length} of its pins did not come with it: ${named.join("; ")}${more}.`);
  }
  if (pins.warning) {
    lines.push(pins.warning);
  }
  const wakesNamed = (list: readonly HaltedWake[], maxText?: number) => {
    const more = list.length > MAX_NAMED ? `; and ${list.length - MAX_NAMED} more` : "";
    return `${list
      .slice(0, MAX_NAMED)
      .map((wake) => wakeLine(wake, maxText))
      .join("; ")}${more}`;
  };
  if (wakes.passed.length > 0) {
    lines.push(
      `${wakes.passed.length} of its timers came due while the position was empty and did not fire: ${wakesNamed(wakes.passed)}.`,
    );
  }
  // The only copy left: told in full, for the new session to set itself.
  if (wakes.failed.length > 0) {
    lines.push(
      `${wakes.failed.length} of its timers could not be set for you; set them again yourself (timer, or oc_cron for a task): ${wakesNamed(wakes.failed, MAX_FAILED_WAKE_TEXT_CHARS)}.`,
    );
  }
  if (wakes.stuck.length > 0) {
    lines.push(
      `${wakes.stuck.length} of its timers could not be moved and are still set for it, so they wake it, not you: ${wakesNamed(wakes.stuck)}.`,
    );
  }
  if (wakes.liveUnread) {
    lines.push(
      "Its own timers could not be read, so any it still had were not moved and may wake it: ask your manager to check them.",
    );
  }
  const names = (resources: readonly string[]) => {
    const named = resources.slice(0, MAX_NAMED).map((resource) => clip(resource, MAX_NAME_CHARS));
    return `${named.join(", ")}${resources.length > MAX_NAMED ? ` and ${resources.length - MAX_NAMED} more` : ""}`;
  };
  if (locks === "failed") {
    lines.push(
      "Its locks could not all be released, so some may stay held until they time out; lock action=status shows them.",
    );
  } else if (locks) {
    if (locks.released.length > 0) {
      lines.push(
        `Its locks were released, since you cannot know how far the work under them got: ${names(locks.released)}. Claim again what you need.`,
      );
    }
    if (locks.left.length > 0) {
      lines.push(`It was queued for ${names(locks.left)}, and those queues were left.`);
    }
  }
  lines.push(`Its finished todo items and its history stay with it, under its own key, ${plan.holderKey}.`);
  return lines.join(" ");
}
