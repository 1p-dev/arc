/**
 * The live arc app (`runtime/assets/apps/arc-live/`) is plain script with no build and no type-check, so its tests run
 * its own files, raw, in the order its page loads them.
 */

// Scripts and the page only: vitest hands a stylesheet over as an empty string (`arc-live-tokens.test.ts` reads those).
const FILES = import.meta.glob<string>(["../../../../runtime/assets/apps/arc-live/*.js", "../../../../runtime/assets/apps/arc-live/*.html"], {
  query: "?raw",
  import: "default",
  eager: true,
});

export function arcLiveFile(name: string): string {
  const found = Object.entries(FILES).find(([path]) => path.endsWith(`/arc-live/${name}`));
  if (!found) throw new Error(`arc-live has no ${name}`);
  return found[1];
}

/** The scripts the page loads, in its order. */
export function arcLiveScripts(): string[] {
  return [...arcLiveFile("index.html").matchAll(/<script src="([^"]+)"/g)].map((match) => match[1]);
}

/** Runs these of the app's scripts (all of them, in the page's order, by default) in the test's window. */
export function runArcLiveScripts(names: string[] = arcLiveScripts()): void {
  for (const name of names) new Function(arcLiveFile(name))();
}

/** What the scripts leave on `window`, so one test's app is not the next one's. */
export const ARC_LIVE_GLOBALS = [
  "ArcLiveDom",
  "ArcLiveModel",
  "ArcLiveTimeline",
  "ArcLiveReads",
  "ArcLivePopover",
  "ArcLiveNeeds",
  "ArcLiveLanes",
  "ArcLiveLists",
  "ArcLiveLayout",
  "ArcLiveTabs",
  "PlayerOne",
] as const;

export function clearArcLiveGlobals(): void {
  for (const name of ARC_LIVE_GLOBALS) delete (window as unknown as Record<string, unknown>)[name];
}
