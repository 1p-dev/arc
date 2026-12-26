/**
 * The words of a model failure that only the owner may read, where they are kept as plain text: a queued message's
 * issue, a flow run's event, an Engram fault, a line in a chat. The text starts with a fixed lead, so whoever answers
 * somebody else can tell it from any other error and shorten it, with no field of its own in each store.
 */

import { CONTACT_FAILURE_TEXT } from "../canon/contact-failure.js";

export const OWNER_FAILURE_LEAD = "Why no model answered: ";

/** The lead and its reason. `leadOwnerFailure` leaves none of the characters that end it, so JSON around it stays whole. */
const LED_REASON_RE = new RegExp(`${OWNER_FAILURE_LEAD}[^\\n"\\\\]*`, "g");
/** Far past any answer's own depth: it only stops a value that holds itself. */
const MAX_DEPTH = 64;

/** A model failure's full reason, as text that can be recognized again. */
export function leadOwnerFailure(reason: string): string {
  if (reason.startsWith(OWNER_FAILURE_LEAD)) {
    return reason;
  }
  const line = reason
    .replaceAll(/\s+/g, " ")
    .replace(/^ ?(?:⚠️ ?|ModelFallbackFailureError: )/u, "")
    .replaceAll('"', "'")
    .replaceAll("\\", "/")
    .trim();
  return `${OWNER_FAILURE_LEAD}${line}`;
}

/** The text with every led reason in it replaced by the neutral sentence. */
export function shortenOwnerFailureText(text: string): string {
  return text.includes(OWNER_FAILURE_LEAD) ? text.replace(LED_REASON_RE, CONTACT_FAILURE_TEXT) : text;
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function shorten(value: unknown, depth: number): unknown {
  if (typeof value === "string") {
    return shortenOwnerFailureText(value);
  }
  if (!value || typeof value !== "object" || depth >= MAX_DEPTH) {
    return value;
  }
  if (Array.isArray(value)) {
    const next = value.map((item) => shorten(item, depth + 1));
    return next.some((item, index) => item !== value[index]) ? next : value;
  }
  if (!isPlainObject(value)) {
    return value;
  }
  let next: Record<string, unknown> | undefined;
  for (const [key, item] of Object.entries(value)) {
    const short = shorten(item, depth + 1);
    if (short !== item) {
      next ??= { ...value };
      next[key] = short;
    }
  }
  return next ?? value;
}

/** The same for every text in an answer. The value itself comes back when nothing in it had to change. */
export function shortenOwnerFailureIn<T>(value: T): T {
  return shorten(value, 0) as T;
}
