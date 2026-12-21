import { describe, expect, it, vi } from "vitest";

import { BACK_LAYER_STATE_KEY, createBackLayers } from "@/lib/back-closes";

/**
 * The phone's Back closes what is open over a page, the top layer first (private-repo/1p/plans/mobile-shell/,
 * section 04, "Back"). A fake history: a list of states and a cursor, where `back()` moves the cursor and fires
 * popstate, as a browser does.
 */
function fakeWindow(initialUrl = "https://app.test/jobs/demo/team") {
  const entries: Array<{ state: Record<string, unknown> | null; url: string }> = [
    { state: { idx: 0 }, url: initialUrl },
  ];
  let at = 0;
  const listeners: Array<() => void> = [];
  const location = {
    get href() {
      return entries[at].url;
    },
  };
  const history = {
    get state() {
      return entries[at].state;
    },
    get length() {
      return entries.length;
    },
    pushState(state: Record<string, unknown>, _unused?: string, url?: string | URL | null) {
      const nextUrl = url ? new URL(String(url), entries[at].url).href : entries[at].url;
      entries.splice(at + 1);
      entries.push({ state, url: nextUrl });
      at += 1;
    },
    replaceState(state: Record<string, unknown>, _unused?: string, url?: string | URL | null) {
      const nextUrl = url ? new URL(String(url), entries[at].url).href : entries[at].url;
      entries[at] = { state, url: nextUrl };
    },
    back() {
      if (at === 0) return;
      at -= 1;
      for (const listener of listeners) listener();
    },
  };
  const win = {
    history,
    location,
    addEventListener: (type: string, listener: () => void) => {
      if (type === "popstate") listeners.push(listener);
    },
  } as unknown as Window;
  /** A navigation by the router: a new page's entry, with no layer's mark. */
  const navigate = (idx: number, url?: string) => history.pushState({ idx }, "", url);
  /** The router rewriting the entry it is on (`navigate(to, { replace: true })`), which drops the layer's mark. */
  const replace = (idx: number, url?: string) => history.replaceState({ idx }, "", url);
  return {
    win,
    history,
    location,
    navigate,
    replace,
    entries: () => entries.slice(0, at + 1).map((entry) => entry.state),
  };
}

/** Runs deferred work at once, so each test reads in order. */
const now = (run: () => void) => run();

describe("the phone's Back", () => {
  it("closes an open sheet instead of leaving the page, and spreads the router's state into its entry", () => {
    const { win, history } = fakeWindow();
    const layers = createBackLayers(win, now);
    const close = vi.fn();
    layers.open(close);
    expect(history.length).toBe(2);
    expect(history.state).toEqual({ idx: 0, [BACK_LAYER_STATE_KEY]: true });
    history.back();
    expect(close).toHaveBeenCalledTimes(1);
    expect(history.state).toEqual({ idx: 0 });
  });

  it("closes the top layer first, then the one under it", () => {
    const { win, history } = fakeWindow();
    const layers = createBackLayers(win, now);
    const menu = vi.fn();
    const panel = vi.fn();
    layers.open(menu);
    layers.open(panel);
    history.back();
    expect(panel).toHaveBeenCalledTimes(1);
    expect(menu).not.toHaveBeenCalled();
    history.back();
    expect(menu).toHaveBeenCalledTimes(1);
  });

  it("gives its entry back when the layer closes another way, so a later Back leaves the page", () => {
    const { win, entries } = fakeWindow();
    const layers = createBackLayers(win, now);
    const release = layers.open(vi.fn());
    release();
    expect(entries()).toEqual([{ idx: 0 }]);
  });

  it("keeps the entry when a picker replaces its menu in the same moment", () => {
    const { win, history, entries } = fakeWindow();
    const pending: Array<() => void> = [];
    const layers = createBackLayers(win, (run) => pending.push(run));
    const releaseMenu = layers.open(vi.fn());
    const picker = vi.fn();
    releaseMenu();
    layers.open(picker);
    for (const run of pending) run();
    expect(entries()).toHaveLength(2);
    history.back();
    expect(picker).toHaveBeenCalledTimes(1);
  });

  it("steps over the entry a layer left when a navigation closed it, so the page is not in the history twice", () => {
    const { win, history, navigate } = fakeWindow();
    const layers = createBackLayers(win, now);
    const release = layers.open(vi.fn());
    navigate(1);
    release();
    // The new page is on top; the layer's entry is under it.
    expect(history.state).toEqual({ idx: 1 });
    history.back();
    expect(history.state).toEqual({ idx: 0 });
  });

  it("gives its entry back even when a route rewrote it at the same URL while the layer was open", () => {
    const { win, replace, entries } = fakeWindow();
    const layers = createBackLayers(win, now);
    const release = layers.open(vi.fn());
    replace(0);
    release();
    expect(entries()).toEqual([{ idx: 0 }]);
  });

  it("keeps a replace navigation to another URL when the layer closes", () => {
    const { win, location, replace, entries } = fakeWindow("https://app.test/jobs/demo/team");
    const layers = createBackLayers(win, now);
    const release = layers.open(vi.fn());
    replace(0, "/jobs/demo/plan");
    release();
    expect(location.href).toBe("https://app.test/jobs/demo/plan");
    expect(entries()).toEqual([{ idx: 0 }, { idx: 0 }]);
  });

  it("keeps a replace navigation that changes only query or hash when the layer closes", () => {
    const { win, location, replace } = fakeWindow("https://app.test/jobs/demo/team");
    const layers = createBackLayers(win, now);
    const release = layers.open(vi.fn());
    replace(0, "/jobs/demo/team?tab=plan");
    release();
    expect(location.href).toBe("https://app.test/jobs/demo/team?tab=plan");
  });

  it("goes on past the layer's entry when the page steps back with nothing open", () => {
    const { win, history, navigate } = fakeWindow();
    navigate(1);
    const pending: Array<() => void> = [];
    const layers = createBackLayers(win, (run) => pending.push(run));
    const release = layers.open(vi.fn());
    // A sheet's choice closes it and steps the page back before the entry is given back.
    release();
    history.back();
    for (const run of pending) run();
    expect(history.state).toEqual({ idx: 0 });
  });
});
