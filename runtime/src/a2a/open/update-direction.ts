/**
 * Whether a change to a public link widens or narrows it (private-repo/1p/plans/shared-documents/
 * D8, lanes/fold.md F5, A28): the one classifier for the agent kind, which core's
 * `classifyShareUpdate` delegates to and the share tool reaches through core.
 *
 * STRICT: narrowing only when provably so. A cap lowered, a limit set where
 * there was none, an allowlist that goes from any origin to a list or loses
 * entries and stays a list, the withheld tools withheld again, and suspend are
 * narrowing. A cap raised or turned off, an allowlist widened or cleared, any
 * change to the visitor notice (it is text a stranger reads, Q21), the
 * withheld tools restored and resume are widening, and a patch with any
 * widening part is widening. An allowlist that will not read admits nobody, so
 * any list written over it widens. A patch that changes nothing is `none`.
 *
 * PURE: no store and no clock, so the share tool may import it.
 */

import { agentShareUpdateCaps, type AgentShareUpdate } from "./share-terms.js";
import type { A2aOpenPublication } from "./types.js";

export type AgentShareUpdateClass = "widening" | "narrowing" | "none";

/** What the classifier reads of the link as it stands. */
export type AgentShareCurrent = Pick<
  A2aOpenPublication,
  "state" | "caps" | "originAllowlist" | "originAllowlistUnreadable" | "visitorNotice" | "restoreWithheldTools"
>;

type Direction = "wider" | "narrower" | "same";

/** A cap: null is no limit, so null is the widest. */
function capDirection(before: number | null, after: number | null): Direction {
  if (before === after) {
    return "same";
  }
  if (after === null) {
    return "wider";
  }
  if (before === null) {
    return "narrower";
  }
  return after < before ? "narrower" : "wider";
}

/** An empty list is any origin, so emptying a list is the widest change. */
function allowlistDirection(current: AgentShareCurrent, after: readonly string[]): Direction {
  if (current.originAllowlistUnreadable) {
    return "wider";
  }
  const before = new Set(current.originAllowlist);
  const next = new Set(after);
  if (before.size === next.size && [...next].every((origin) => before.has(origin))) {
    return "same";
  }
  if (next.size === 0) {
    return "wider";
  }
  if (before.size === 0) {
    return "narrower";
  }
  return [...next].every((origin) => before.has(origin)) ? "narrower" : "wider";
}

function directions(current: AgentShareCurrent, update: AgentShareUpdate): Direction[] {
  const found: Direction[] = agentShareUpdateCaps(update).map(([key, value]) => capDirection(current.caps[key], value));
  if (update.originAllowlist !== undefined) {
    found.push(allowlistDirection(current, update.originAllowlist));
  }
  if (update.visitorNotice !== undefined) {
    found.push((update.visitorNotice ?? undefined) === current.visitorNotice ? "same" : "wider");
  }
  if (update.restoreWithheldTools !== undefined && update.restoreWithheldTools !== current.restoreWithheldTools) {
    found.push(update.restoreWithheldTools ? "wider" : "narrower");
  }
  if (update.suspended === true && current.state === "open") {
    found.push("narrower");
  }
  if (update.suspended === false && current.state === "suspended") {
    found.push("wider");
  }
  return found;
}

export function classifyAgentShareUpdate(current: AgentShareCurrent, update: AgentShareUpdate): AgentShareUpdateClass {
  const found = directions(current, update);
  if (found.includes("wider")) {
    return "widening";
  }
  return found.includes("narrower") ? "narrowing" : "none";
}
