/**
 * What a session that takes a position over gets from its last holder beside
 * the label (Frank, 2026-11-17; private-repo
 * `1p/plans/arc/sections/02-the-tree.md`, "Positions"). The take-over itself is
 * the start by label (`label-takeover.ts`); this is the rest of it, said out
 * loud: the start's result counts what came and what did not, and one system
 * entry tells the new session the same before its first message.
 *
 * - **Open todo items** move in the claim's own store write, so they move
 *   once however many starts race for the label.
 * - **Pins** are copied before the claim, after the start's own, which win
 *   (`pins-service.ts` `pinInherited`). A copy, so a start whose claim is
 *   refused, and whose session is removed, took nothing from the holder.
 * - **Locks** the holder held or waited for are released after the claim and
 *   named, since the new session cannot know how far the work under them got
 *   (`locks/service.ts` `releaseLocksOfSessions`).
 *
 * Everything after the claim is best effort: the label has passed by then, and
 * undoing a start that holds its position would leave the position empty.
 */
import type { PlayerOneConfig } from "../../config/config.js";
import { appendSystemEntryMakingTranscript } from "../../gateway/system-entry.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { releaseLocksOfSessions } from "../../locks/service.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { type PinNotCarried, pinInherited } from "../pins/pins-service.js";
import { readPinTargetEntry } from "../pins/pins-store.js";
import type { PlannedLabelTakeover } from "./label-takeover.js";

const log = createSubsystemLogger("agents/team-chat");

/** The pins a new session got from the position's last holder, and those it did not. */
export type PinsInherited = {
  carried: number;
  notCarried: PinNotCarried[];
  /** The 64 KB warning, when the copies took the session's pins past it. */
  warning?: string;
  /** The holder's pins could not be read, so none were copied. */
  unreadable?: true;
};

/**
 * What the start's result says the take-over passed on: a count of each kind
 * that came, and of each that did not, the second only when something did not.
 */
export type PositionTakeOverReport = {
  tookOver: { todos: number; pins: number };
  /** How many did not come, or that the holder's pins could not be read at all. */
  notMoved?: { pins?: number | "unreadable" };
  /** The locks the holder held, released; "failed" when the lock store could not give them all up. */
  locksReleased?: string[] | "failed";
  /** The locks it was queued for, whose queues it left: no work began under them. */
  lockWaitsLeft?: string[];
};

/** What the take-over's last part does outside the session store, for tests to stand in for. */
export type SettleDeps = {
  appendEntry: typeof appendSystemEntryMakingTranscript;
  releaseLocks: (sessionKey: string) => Promise<{ released: string[]; left: string[] }>;
};

const DEFAULT_SETTLE_DEPS: SettleDeps = {
  appendEntry: (params) => appendSystemEntryMakingTranscript(params),
  releaseLocks: (sessionKey) => releaseLocksOfSessions([sessionKey]),
};

type LocksGivenUp = { released: string[]; left: string[] } | "failed";

/** Copy the holder's pins to the new session, the start's own already in place. Never throws. */
export async function inheritPositionPins(params: {
  cfg: PlayerOneConfig;
  plan: PlannedLabelTakeover;
  newSessionKey: string;
}): Promise<PinsInherited> {
  try {
    const holder = readPinTargetEntry(params.plan.holderKey);
    if (!holder) {
      return { carried: 0, notCarried: [] };
    }
    return await pinInherited(
      {
        cfg: params.cfg,
        sessionKey: params.newSessionKey,
        self: false,
        pinnedBy: { sessionKey: params.plan.holderKey, label: params.plan.label },
        ownerRuns: readPinTargetEntry(params.newSessionKey)?.ownerAuthority === true,
        now: Date.now(),
      },
      { entry: holder, pinner: { sessionKey: params.plan.holderKey, label: params.plan.label } },
    );
  } catch (error) {
    log.warn("the position's pins were not copied", {
      evt: "position-pins-not-inherited",
      holder: params.plan.holderKey,
      newSession: params.newSessionKey,
      error: formatErrorMessage(error),
    });
    return { carried: 0, notCarried: [], unreadable: true };
  }
}

const MAX_NAMED = 8;
const MAX_NAME_CHARS = 80;
const MAX_REASON_CHARS = 160;

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 3)}...` : text);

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
}): string {
  const { plan, todos, pins, locks } = params;
  const lines = [
    `You have taken over the position ${JSON.stringify(plan.label)}. Its last holder, ${plan.holderKey}, ${plan.endedAs === "halted" ? "was halted" : plan.endedAs === "stopped" ? "was stopped" : plan.endedAs}; it is labelled ${JSON.stringify(plan.movedTo)} now, and its place in the tree is yours.`,
  ];
  const came = [
    todos > 0 ? `${plural(todos, "open todo item", "open todo items")} (todo action=view lists them)` : undefined,
    pins.carried > 0 ? plural(pins.carried, "pin", "pins") : undefined,
  ].filter((part): part is string => part !== undefined);
  const nothingElse = pins.notCarried.length === 0 && !pins.unreadable;
  lines.push(
    came.length > 0
      ? `From it you have ${came.join(" and ")}.`
      : nothingElse
        ? "It had no open todo items or pins to pass on."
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

/**
 * After the claim: tell the new session what it took over, and say the same to
 * the start's result. The entry is written before the start's first message is
 * delivered, so it is read with that message.
 */
export async function settlePositionTakeOver(params: {
  plan: PlannedLabelTakeover;
  newSessionKey: string;
  todos: number;
  pins: PinsInherited;
  deps?: Partial<SettleDeps>;
}): Promise<PositionTakeOverReport> {
  const { plan, newSessionKey, todos, pins } = params;
  const deps: SettleDeps = { ...DEFAULT_SETTLE_DEPS, ...params.deps };
  let locks: LocksGivenUp;
  try {
    locks = await deps.releaseLocks(plan.holderKey);
  } catch (error) {
    locks = "failed";
    log.warn("the position's last holder kept its locks", {
      evt: "position-takeover-locks-not-released",
      holder: plan.holderKey,
      error: formatErrorMessage(error),
    });
  }
  const notMoved = pins.unreadable
    ? { pins: "unreadable" as const }
    : pins.notCarried.length > 0
      ? { pins: pins.notCarried.length }
      : undefined;
  const report: PositionTakeOverReport = {
    tookOver: { todos, pins: pins.carried },
    ...(notMoved ? { notMoved } : {}),
    ...(locks === "failed" ? { locksReleased: "failed" as const } : {}),
    ...(locks !== "failed" && locks.released.length > 0 ? { locksReleased: locks.released } : {}),
    ...(locks !== "failed" && locks.left.length > 0 ? { lockWaitsLeft: locks.left } : {}),
  };
  try {
    const written = await deps.appendEntry({
      sessionKey: newSessionKey,
      type: "position-taken-over",
      text: describePositionTakeOver({ plan, todos, pins, locks }),
      data: { label: plan.label, holder: plan.holderKey, movedTo: plan.movedTo, ...report },
      idempotencyKey: `position-taken-over:${newSessionKey}`,
    });
    if (!written.ok) {
      throw new Error(written.error ?? "not written");
    }
  } catch (error) {
    log.warn("the new session was not told what it took over", {
      evt: "position-takeover-entry-not-written",
      newSession: newSessionKey,
      error: formatErrorMessage(error),
    });
  }
  log.info("position taken over", {
    evt: "position-takeover",
    holder: plan.holderKey,
    newSession: newSessionKey,
    todos,
    pins: pins.carried,
    pinsNotCarried: pins.notCarried.length,
    locksReleased: locks === "failed" ? "failed" : locks.released.length,
    lockWaitsLeft: locks === "failed" ? 0 : locks.left.length,
  });
  return report;
}
