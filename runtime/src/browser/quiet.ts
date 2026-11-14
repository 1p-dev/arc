// Whether the page has stopped changing: no DOM mutation for a short while, capped.
//
// After the goal loop types into a field, a live search (GOV.UK's, a store's suggestions) re-renders its
// results a moment later, and a click on an element that render is replacing is "page changed" with no
// navigation (a live run, 2026-11-14). A fixed wait guesses how long that takes; this waits for the page
// to say. The probe closes over nothing: Playwright sends it to the page as source text, and the Sidekick
// extension runs the same function in the tab for the person's own browser (`POST /quiet`).

/** No mutation for this long counts as quiet. */
export const QUIET_MS = 300;
/** The most a settle waits, quiet or not: a page that animates for ever is not waited on for ever. */
export const QUIET_MAX_MS = 2000;

export type QuietOptions = { quietMs: number; maxMs: number };
/** `quiet` is false when the cap ended the wait. */
export type QuietResult = { quiet: boolean; waitedMs: number };

/** Clamp a caller's numbers to what a settle may wait: at least 50 ms quiet, and never longer than the cap's own ceiling. */
export function clampQuiet(input: { quietMs?: unknown; maxMs?: unknown }): QuietOptions {
  const number = (value: unknown, fallback: number): number =>
    typeof value === "number" && Number.isFinite(value) ? value : fallback;
  const quietMs = Math.min(Math.max(number(input.quietMs, QUIET_MS), 50), 2000);
  const maxMs = Math.min(Math.max(number(input.maxMs, QUIET_MAX_MS), quietMs), 5000);
  return { quietMs, maxMs };
}

/** Asked in the page: resolves when nothing in the document has changed for `quietMs`, or at `maxMs`. */
export function quietProbeInPage(options: QuietOptions): Promise<QuietResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    let quietTimer: ReturnType<typeof setTimeout> | undefined;
    let capTimer: ReturnType<typeof setTimeout> | undefined;
    const observer = new MutationObserver(() => arm());
    const finish = (quiet: boolean): void => {
      observer.disconnect();
      clearTimeout(quietTimer);
      clearTimeout(capTimer);
      resolve({ quiet, waitedMs: Date.now() - started });
    };
    const arm = (): void => {
      clearTimeout(quietTimer);
      quietTimer = setTimeout(() => finish(true), options.quietMs);
    };
    capTimer = setTimeout(() => finish(false), options.maxMs);
    observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    arm();
  });
}
