/**
 * Stops under way, by browser, so a call that needs the browser waits for one
 * to finish.
 *
 * A stopping Chromium keeps answering for a moment, so asking whether it
 * answers cannot tell it from a running one. An operation that needs the
 * profile to itself after the stop (a reset or a delete that moves its folder,
 * the visible window that takes its port) is tracked as one stop from its start
 * to its end. Nothing inside a tracked operation may ask for the browser: that
 * would wait for itself.
 *
 * The stop itself never waits for a start: it is also how a hung browser is
 * recovered, and that must not queue behind the call that hangs.
 */
const stopsByBrowser = new Map<string, Promise<void>>();

/** Endpoint as well as name, so a sandbox's profile of the same name is another browser than the host's. */
export function browserStopKey(profile: { name: string; cdpUrl: string }): string {
  return `${profile.name}\u0000${profile.cdpUrl}`;
}

/** Run a stop, and let `waitForBrowserStop` see it until it has settled. */
export function trackBrowserStop<T>(browserKey: string, stop: () => Promise<T>): Promise<T> {
  const stopping = stop();
  const settled: Promise<void> = Promise.allSettled([stopsByBrowser.get(browserKey), stopping]).then(() => {
    if (stopsByBrowser.get(browserKey) === settled) {
      stopsByBrowser.delete(browserKey);
    }
  });
  stopsByBrowser.set(browserKey, settled);
  return stopping;
}

export function isBrowserStopUnderWay(browserKey: string): boolean {
  return stopsByBrowser.has(browserKey);
}

/** Resolves once no stop of this browser is under way. A failed stop is for its own caller to report. */
export async function waitForBrowserStop(browserKey: string): Promise<void> {
  for (let stopping = stopsByBrowser.get(browserKey); stopping; stopping = stopsByBrowser.get(browserKey)) {
    await stopping;
  }
}
