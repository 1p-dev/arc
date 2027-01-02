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

/** An element's box in page pixels, as Playwright's `boundingBox()` answers it. */
export type ElementBox = { x: number; y: number; width: number; height: number };

/**
 * What the caller knows of the page, to tell a cover from a link only a screen reader can see. Both are
 * optional, and without a box the answer never says the element is covered: Playwright's log alone cannot
 * tell a real overlay from a 1-px skip link whose centre happens to lie on its neighbour (the 2026-09-21 X
 * and Ryanair links, and the e2e `hiddenlink` fixture of 2026-11-14). `box` is `null` when the element has
 * no layout box at all, and absent when nobody looked.
 */
export type FriendlyErrorHints = {
  box?: ElementBox | null;
  viewport?: { width: number; height: number } | null;
  tabHidden?: boolean;
};

/** A skip link is clipped to about a pixel: at most this wide and this high. */
const SCREEN_READER_ONLY_MAX_SIDE_PX = 2;
/** A link moved off screen sits this far to the left or above the page (left: -9999px). */
const SCREEN_READER_ONLY_OFFSET_PX = -1000;

/** Whether a box is one only a screen reader reaches: no box, about 1 by 1, or far off the page's top left. */
export function isScreenReaderOnlyBox(box: ElementBox | null): boolean {
  return (
    box === null ||
    (box.width <= SCREEN_READER_ONLY_MAX_SIDE_PX && box.height <= SCREEN_READER_ONLY_MAX_SIDE_PX) ||
    box.x < SCREEN_READER_ONLY_OFFSET_PX ||
    box.y < SCREEN_READER_ONLY_OFFSET_PX
  );
}

const boxOutsideViewport = (box: ElementBox, viewport: { width: number; height: number }): boolean =>
  box.x + box.width <= 0 || box.y + box.height <= 0 || box.x >= viewport.width || box.y >= viewport.height;

/** What stopped a click that found its element, from the log's last state and what the box says. Pure. */
export type BlockedKind = "covered" | "unreachable" | "hidden" | "unknown";

export function classifyBlocked(params: {
  log: "covered" | "off-screen" | "hidden";
  hints?: FriendlyErrorHints;
}): BlockedKind {
  const { log, hints } = params;
  if (log === "hidden") {
    return "hidden";
  }
  const box = hints?.box;
  if (box !== undefined && isScreenReaderOnlyBox(box)) {
    return "hidden";
  }
  if (log === "off-screen") {
    return "unreachable";
  }
  // The log says something intercepts the click: only a real box, in view, makes that an overlay.
  if (box === undefined) {
    return "unknown";
  }
  const viewport = hints?.viewport;
  return box !== null && viewport && boxOutsideViewport(box, viewport) ? "unreachable" : "covered";
}

const CALL_LOG_ESC = String.fromCharCode(27);
const CLICK_DISPATCH_LINE =
  /^(?:- |\d+\s*×\s*)(?:performing (?:click|dblclick|tap) action|(?:click|dblclick|tap) action done|waiting for scheduled navigations to finish)$/;
const PRE_DISPATCH_LINE =
  /^(?:- |\d+\s*×\s*)(?:attempting |retrying |waiting for (?:locator|element)|scrolling into view|element is not |element is outside )|intercepts pointer events|not receiv(?:e|ing) pointer events/;
const TRIAL_RUN_LINE = /^(?:- |\d+\s*×\s*)(?:attempting|retrying) .+ \(trial run\)$/;

/** True when Playwright's call log reached click dispatch (or post-click wait) on its last attempt. */
function failedAfterClickDispatch(message: string): boolean {
  const callLogAt = message.indexOf("Call log:");
  if (callLogAt < 0) {
    return false;
  }
  const raw = message.slice(callLogAt).replaceAll(`${CALL_LOG_ESC}[2m`, "").replaceAll(`${CALL_LOG_ESC}[22m`, "");
  let dispatched = false;
  for (const entry of raw.split("\n")) {
    const line = entry.trim();
    if (TRIAL_RUN_LINE.test(line)) {
      return false;
    }
    if (CLICK_DISPATCH_LINE.test(line)) {
      dispatched = true;
    } else if (PRE_DISPATCH_LINE.test(line)) {
      dispatched = false;
    }
  }
  return dispatched;
}

const HIDDEN_SENTENCE = (selector: string): string =>
  `Element "${selector}" is on the page but hidden. ` +
  `That is normal for links only a screen reader can see, such as "Skip to main content" or ` +
  `"View keyboard shortcuts", which are often the first links in a snapshot. ` +
  `The ref is good and a new snapshot will not change this: choose a different element.`;

const BACKGROUND_TAB_SENTENCE = (selector: string): string =>
  `Element "${selector}" could not be acted on because this tab is in the background ` +
  `(hidden or has no viewport height). Bring the tab to the front with the browser tool's ` +
  `focus action, then try again.`;

export function toAIFriendlyError(error: unknown, selector: string, hints?: FriendlyErrorHints): Error {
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
  // Waiting for text or an element to disappear (`waitFor({ state: "hidden" })`) times out when it
  // is still visible on the page. Handle it before the click-blocked checks so Playwright's
  // "locator resolved to <el>" call log is never misreported as a hidden/covered/unreachable control.
  if (timedOut && message.includes("to be hidden")) {
    return new Error(
      `Timed out waiting for "${selector}" to disappear: it is still visible on the page. ` +
        `Take a snapshot to see where it still appears.`,
    );
  }
  if (timedOut && failedAfterClickDispatch(message)) {
    const lead = message.includes("Timeout")
      ? `Timed out waiting for the page to settle after clicking "${selector}"`
      : `Click on "${selector}" did not finish cleanly`;
    return new Error(
      `${lead}. The click may have worked (for example, opening a new tab or starting a slow navigation). ` +
        `Check the page or open tabs before trying again.`,
    );
  }
  const covered = Math.max(
    lastAt(message, "intercepts pointer events"),
    lastAt(message, "not receive pointer events"),
    lastAt(message, "not receiving pointer events"),
  );
  const offScreen = lastAt(message, "outside of the viewport");
  const hidden = lastAt(message, "not visible");
  const stopped = Math.max(covered, offScreen, hidden);
  const zeroHeight = hints?.viewport != null && hints.viewport.height <= 0;

  // Found, and still could not be acted on: Playwright's call log says why, and the reasons have different
  // remedies, so they are told apart by the last thing the log says AND by the element's box. Live on
  // 2026-09-21 an agent asked to click any link took the first one on X and then on Ryanair, links only a
  // screen reader can see, and was told "not found". Live on 2026-11-14 an "Add to cart" in a live browser was
  // covered by the password manager's save prompt and was told the same screen-reader sentence. The fix for
  // that one broke the first: a skip link clipped to a pixel logs that its neighbour "intercepts pointer
  // events", and one moved off screen logs "outside of the viewport" after Playwright already scrolled. The
  // box settles it: about 1 by 1, no box, or far off the page is a link only a screen reader can see.
  if (stopped >= 0 && stopped !== hidden) {
    const kind = classifyBlocked({ log: stopped === covered ? "covered" : "off-screen", hints });
    if (kind === "hidden") {
      return new Error(HIDDEN_SENTENCE(selector));
    }
    if (kind === "covered") {
      const line = message.slice(message.lastIndexOf("\n", covered) + 1, covered + "intercepts pointer events".length);
      const by = describeInterceptor(line);
      return new Error(
        `${COVERED_MARK} Element "${selector}" is on the page but covered${by ? ` by ${by}` : " by another element"}, ` +
          `which takes the click. Dismiss it (close it, or press its own control) and try again. ` +
          `POST /cover with the ref lists the controls of what covers it.`,
      );
    }
    if (kind === "unreachable") {
      if (timedOut && zeroHeight) {
        return new Error(BACKGROUND_TAB_SENTENCE(selector));
      }
      return new Error(
        `Element "${selector}" is on the page but cannot be reached where it is: it is outside the visible area, ` +
          `and Playwright already tried to scroll to it. ` +
          `The ref is good and a new snapshot will not change this: choose a different element.`,
      );
    }
    // Nobody looked at the element's box: the log alone does not say whether something real sits on it.
    return new Error(
      `Element "${selector}" is on the page but cannot be acted on where it is: another element takes the click, ` +
        `or it is hidden or off screen. The ref is good and a new snapshot will not change this: choose a ` +
        `different element, or look at the page for a pop-up in front of it.`,
    );
  }

  if (
    timedOut &&
    (hints?.tabHidden === true || zeroHeight) &&
    message.includes("locator resolved to") &&
    !message.includes("not enabled")
  ) {
    return new Error(BACKGROUND_TAB_SENTENCE(selector));
  }

  if (timedOut && message.includes("locator resolved to") && stopped >= 0 && stopped === hidden) {
    return new Error(HIDDEN_SENTENCE(selector));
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
