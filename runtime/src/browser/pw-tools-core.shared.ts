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

  // Found, and still could not be acted on. Playwright's log says "locator
  // resolved to <a ...>" once it has the element, so its absence is what "not
  // found" means and its presence is something else entirely: the element is
  // there and cannot be reached where it is. Live on 2026-09-21 an agent asked
  // to click any link took the first one on X and then on Ryanair, both links
  // only a screen reader can see, was told "not found or not visible. Run a new
  // snapshot", did, got the same ref, failed the same way, and reported that
  // snapshots hand out refs that are immediately rejected. The old sentence
  // was wrong about the cause and wrong about the remedy.
  if ((message.includes("Timeout") || message.includes("waiting for")) && message.includes("locator resolved to")) {
    return new Error(
      `Element "${selector}" is on the page but cannot be acted on where it is: it is hidden, off screen or covered. ` +
        `That is normal for links only a screen reader can see, such as "Skip to main content" or ` +
        `"View keyboard shortcuts", which are often the first links in a snapshot. ` +
        `The ref is good and a new snapshot will not change this: choose a different element.`,
    );
  }

  if (
    (message.includes("Timeout") || message.includes("waiting for")) &&
    (message.includes("to be visible") || message.includes("not visible"))
  ) {
    return new Error(
      `Element "${selector}" not found or not visible. Run a new snapshot to see current page elements.`,
    );
  }

  if (
    message.includes("intercepts pointer events") ||
    message.includes("not visible") ||
    message.includes("not receive pointer events")
  ) {
    return new Error(
      `Element "${selector}" is not interactable (hidden or covered). ` +
        `Try scrolling it into view, closing overlays, or re-snapshotting.`,
    );
  }

  return error instanceof Error ? error : new Error(message);
}
