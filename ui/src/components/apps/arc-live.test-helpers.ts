/**
 * The live arc app (`runtime/assets/apps/arc-live/`) is plain script with no build and no type-check, so its tests run
 * its own files, raw, in the order its page loads them.
 */
import { afterAll } from "vitest";

// Scripts and the page only: vitest hands a stylesheet over as an empty string (`arc-live-tokens.test.ts` reads those).
const FILES = import.meta.glob<string>(["../../../../runtime/assets/apps/arc-live/*.js", "../../../../runtime/assets/apps/arc-live/*.html"], {
  query: "?raw",
  import: "default",
  eager: true,
});
// What Arc ships to every app under `__ui/` (`runtime/src/apps/app-ui-assets.ts`): the org chart.
const SHIPPED = import.meta.glob<string>("../../../../runtime/assets/apps/org-chart.js", { query: "?raw", import: "default", eager: true });

/** One of the app's files, or one it names under `__ui/` that the runtime serves from Arc's shipped assets. */
export function arcLiveFile(name: string): string {
  const shipped = /^__ui\/(.+)$/.exec(name);
  const files = shipped ? SHIPPED : FILES;
  const tail = shipped ? `/apps/${shipped[1]}` : `/arc-live/${name}`;
  const found = Object.entries(files).find(([path]) => path.endsWith(tail));
  if (!found) throw new Error(`arc-live has no ${name}`);
  return found[1];
}

/**
 * The scripts the page loads, in its order, without the scroll bar's, which the web UI serves by an absolute address
 * (`arc-live-scrollbar.test.ts` runs that one). The shipped org chart (`__ui/`) is left out unless asked for: a test that
 * draws the Organization tab hands the page a fake `PlayerOneUI.orgChart`, as the SDK is faked, and without one the tab
 * shows its plain list.
 */
export function arcLiveScripts({ shipped = false }: { shipped?: boolean } = {}): string[] {
  return [...arcLiveFile("index.html").matchAll(/<script src="([^"]+)"/g)].map((match) => match[1]).filter((name) => !name.startsWith("/") && (shipped || !name.startsWith("__ui/")));
}

/** Runs these of the app's scripts (all of them, in the page's order, by default) in the test's window. */
export function runArcLiveScripts(names: string[] = arcLiveScripts()): void {
  for (const name of names) new Function(arcLiveFile(name))();
}

/** What the scripts leave on `window`, so one test's app is not the next one's: a page left behind would get a tab. */
export const ARC_LIVE_GLOBALS = [
  "ArcLiveDom",
  "ArcLiveModel",
  "ArcLiveTimeline",
  "ArcLiveReads",
  "ArcLivePopover",
  "ArcLiveLanes",
  "ArcLiveLists",
  "ArcLiveTabs",
  "ArcLiveOrgTree",
  "ArcLiveOrg",
  "ArcLiveActivity",
  "ArcLiveTasks",
  "ArcLiveDecisions",
  "PlayerOne",
  "PlayerOneUI",
] as const;

export function clearArcLiveGlobals(): void {
  for (const name of ARC_LIVE_GLOBALS) delete (window as unknown as Record<string, unknown>)[name];
}

/**
 * Pins the viewer's time zone for the test file that calls this (Frank's, by default), so a moment said as a person
 * says it ("today 11:00", `ArcLiveDom.when`) reads the same on every runner. Node takes a new `TZ` at once.
 */
export function pinTimeZone(zone = "Europe/Malta"): void {
  const was = process.env.TZ;
  process.env.TZ = zone;
  afterAll(() => {
    if (was === undefined) delete process.env.TZ;
    else process.env.TZ = was;
  });
}
