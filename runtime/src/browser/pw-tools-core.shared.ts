import { parseRoleRef } from "./pw-role-snapshot.js";

let nextUploadArmId = 0;
let nextDialogArmId = 0;
let nextDownloadArmId = 0;

export function bumpUploadArmId(): number {
  nextUploadArmId += 1;
  return nextUploadArmId;
}

export function bumpDialogArmId(): number {
  nextDialogArmId += 1;
  return nextDialogArmId;
}

export function bumpDownloadArmId(): number {
  nextDownloadArmId += 1;
  return nextDownloadArmId;
}

export function requireRef(value: unknown): string {
  const raw = typeof value === "string" ? value.trim() : "";
  const roleRef = raw ? parseRoleRef(raw) : null;
  const ref = roleRef ?? (raw.startsWith("@") ? raw.slice(1) : raw);
  if (!ref) {
    throw new Error("ref is required");
  }
  return ref;
}

export function requireRefOrSelector(
  ref: string | undefined,
  selector: string | undefined,
): { ref?: string; selector?: string } {
  const trimmedRef = typeof ref === "string" ? ref.trim() : "";
  const trimmedSelector = typeof selector === "string" ? selector.trim() : "";
  if (!trimmedRef && !trimmedSelector) {
    throw new Error("ref or selector is required");
  }
  return {
    ref: trimmedRef || undefined,
    selector: trimmedSelector || undefined,
  };
}

export function normalizeTimeoutMs(timeoutMs: number | undefined, fallback: number) {
  return Math.max(500, Math.min(120_000, timeoutMs ?? fallback));
}

/**
 * The mark a covered refusal carries, so a caller can tell it from the others by this token and not by its
 * wording (the sentence around it is for the agent and may be reworded). The Sidekick extension vendors this
 * file and its refusals reach the runtime as text, so the mark is the contract.
 */
export const COVERED_MARK = "[covered]";

/** Whether an error message is the covered refusal of `toAIFriendlyError`. */
export function isCoveredRefusal(message: string): boolean {
  return message.includes(COVERED_MARK);
}

const INTERCEPTOR_ID_MAX = 40;
const INTERCEPTOR_CLASS_MAX = 60;
const INTERCEPTOR_TEXT_MAX = 40;
const INTERCEPTOR_LINE_MAX = 600;
/** Elements whose own text is what a person typed or chose: never named by it. */
const VALUE_TAGS = new Set(["input", "textarea", "select", "option"]);

const cut = (text: string, max: number): string => {
  const flat = text
    .replace(/[\p{Cc}"<>]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}\u2026` : flat;
};

/**
 * Playwright's log line for what took the click: `<div id="x" class="y">text</div> intercepts pointer events`,
 * or `<button ...>...</button> from <div class="z"> subtree intercepts pointer events` when it sits inside
 * another tree. Says it as a trimmed tag with its id, class and a short text, and nothing else: no other
 * attribute, no text at all from a field (whose text is what someone typed or picked) and none that holds
 * an `@`.
 */
function describeInterceptor(rawLine: string): string | null {
  // A hostile page cannot make the pattern below backtrack for long: Playwright's own preview is short.
  const line = rawLine.slice(-INTERCEPTOR_LINE_MAX);
  const preview = /(<[a-zA-Z][^\n]*?>[^\n]*?)\s+(?:from\s+.*?\s+subtree\s+)?intercepts pointer events/.exec(line)?.[1];
  const tag = preview ? /^<([a-zA-Z][a-zA-Z0-9-]*)/.exec(preview)?.[1]?.toLowerCase() : undefined;
  if (!preview || !tag) {
    return null;
  }
  const open = /^<[^>]*>/.exec(preview)?.[0] ?? "";
  const id = /\sid=(?:"([^"]*)"|'([^']*)')/.exec(open);
  const cls = /\sclass=(?:"([^"]*)"|'([^']*)')/.exec(open);
  const inner = VALUE_TAGS.has(tag)
    ? ""
    : cut(preview.slice(open.length).replace(/<\/[^>]*>?$/, ""), INTERCEPTOR_TEXT_MAX);
  // A prompt such as "Save login for ada@example.com" names the person: its text is left out.
  const text = inner.includes("@") ? "" : inner;
  const idText = id ? cut(id[1] ?? id[2] ?? "", INTERCEPTOR_ID_MAX) : "";
  const classText = cls ? cut(cls[1] ?? cls[2] ?? "", INTERCEPTOR_CLASS_MAX) : "";
  return (
    `<${tag}${idText ? ` id="${idText}"` : ""}${classText ? ` class="${classText}"` : ""}>` +
    (text ? `${text}</${tag}>` : "")
  );
}

/** Where a log marker last appears, or -1: the last state Playwright saw is the one that stopped the action. */
const lastAt = (message: string, marker: string): number => message.lastIndexOf(marker);

export function toAIFriendlyError(error: unknown, selector: string): Error {
  const message = error instanceof Error ? error.message : String(error);

  if (message.includes("strict mode violation")) {
    const countMatch = message.match(/resolved to (\d+) elements/);
    const count = countMatch ? countMatch[1] : "multiple";
    return new Error(
      `Selector "${selector}" matched ${count} elements. ` +
        `Run a new snapshot to get updated refs, or use a different ref.`,
    );
  }

  const timedOut = message.includes("Timeout") || message.includes("waiting for");
  const covered = Math.max(
    lastAt(message, "intercepts pointer events"),
    lastAt(message, "not receive pointer events"),
    lastAt(message, "not receiving pointer events"),
  );
  const offScreen = lastAt(message, "outside of the viewport");
  const hidden = lastAt(message, "not visible");
  const stopped = Math.max(covered, offScreen, hidden);

  // Found, and still could not be acted on: Playwright's call log says why, and the three reasons have three
  // different remedies, so they are told apart by the last thing the log says. Live on 2026-09-21 an agent
  // asked to click any link took the first one on X and then on Ryanair, links only a screen reader can see,
  // and was told "not found". Live on 2026-11-14 an "Add to cart" in a live browser was covered by the password
  // manager's save prompt and was told the same screen-reader sentence, which is wrong for a covered element:
  // the remedy there is to dismiss what covers it.
  if (stopped >= 0 && stopped === covered) {
    const line = message.slice(message.lastIndexOf("\n", covered) + 1, covered + "intercepts pointer events".length);
    const by = describeInterceptor(line);
    return new Error(
      `${COVERED_MARK} Element "${selector}" is on the page but covered${by ? ` by ${by}` : " by another element"}, ` +
        `which takes the click. Dismiss it (close it, or press its own control) and try again. ` +
        `POST /cover with the ref lists the controls of what covers it.`,
    );
  }

  if (stopped >= 0 && stopped === offScreen) {
    return new Error(
      `Element "${selector}" is on the page but outside the visible area. ` +
        `Scroll it into view (or scroll its container) and try again.`,
    );
  }

  if (timedOut && message.includes("locator resolved to") && stopped >= 0 && stopped === hidden) {
    return new Error(
      `Element "${selector}" is on the page but hidden. ` +
        `That is normal for links only a screen reader can see, such as "Skip to main content" or ` +
        `"View keyboard shortcuts", which are often the first links in a snapshot. ` +
        `The ref is good and a new snapshot will not change this: choose a different element.`,
    );
  }

  if (timedOut && message.includes("locator resolved to")) {
    // Found, stopped on something the log does not name: it is not "not found", and a new snapshot gives the same ref.
    return new Error(
      `Element "${selector}" is on the page but cannot be acted on where it is. ` +
        `The ref is good and a new snapshot will not change this: scroll, close anything in front of it, or choose a different element.`,
    );
  }

  if (timedOut && (message.includes("to be visible") || message.includes("not visible"))) {
    return new Error(
      `Element "${selector}" not found or not visible. Run a new snapshot to see current page elements.`,
    );
  }

  if (message.includes("not visible")) {
    return new Error(
      `Element "${selector}" is not interactable (hidden). Try scrolling it into view or re-snapshotting.`,
    );
  }

  return error instanceof Error ? error : new Error(message);
}
