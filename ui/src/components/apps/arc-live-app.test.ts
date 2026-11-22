import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The first app, `runtime/assets/apps/arc-live/`, is plain script with no type-check, so it runs here against a fake
 * SDK: what it asks for, what it draws, and that it re-reads only for its own arc.
 */

const FILES = import.meta.glob<string>(
  ["../../../../runtime/assets/apps/arc-live/index.html", "../../../../runtime/assets/apps/arc-live/render.js", "../../../../runtime/assets/apps/arc-live/app.js"],
  { query: "?raw", import: "default", eager: true },
);
const file = (name: string) => Object.entries(FILES).find(([path]) => path.endsWith(`/arc-live/${name}`))?.[1] ?? "";

const LEAD = "agent:main:lead";
const WORKER = "agent:main:worker-1";
/** A tree whose only journal rows are the runtime's: a harness main started that wrote nothing itself. */
const QUIET = "agent:main:quiet";

const TREE = {
  ok: true,
  rootKey: LEAD,
  truncated: false,
  divisions: [],
  sessions: [
    { key: LEAD, parentKey: null, depth: 0, title: "Lead chat", label: null, role: null, state: "running", halted: false, divisionName: null, statusLine: "Planning the launch", latestEntry: null },
    {
      key: WORKER,
      parentKey: LEAD,
      depth: 1,
      title: null,
      label: "designer",
      role: "worker",
      state: "done",
      halted: false,
      divisionName: "Brand",
      statusLine: null,
      latestEntry: { id: 3, at: 1_700_000_000_000, kind: "task", status: "completed", taskId: "t1", note: "<img src=x onerror=alert(1)>" },
    },
  ],
};

function fakeGateway() {
  const events: Record<string, Array<(payload: unknown) => void>> = {};
  const request = vi.fn(async (method: string, params: { sessionKey?: string; limit?: number; runtime?: boolean }) => {
    if (method === "journal.query") {
      const entries = [{ arc: LEAD, rootKey: LEAD }, { arc: "agent:main:other", rootKey: "agent:main:other" }, { arc: LEAD }];
      // The journal leaves the runtime's own rows out unless a read asks for them.
      return { ok: true, payload: { ok: true, entries: params.runtime === true ? [...entries, { arc: null, rootKey: QUIET, runtime: true }] : entries } };
    }
    if (method === "arc.tree" && params.sessionKey === QUIET) {
      return { ok: true, payload: { ok: true, rootKey: QUIET, sessions: [{ ...TREE.sessions[0], key: QUIET, title: "Quiet chat" }] } };
    }
    if (method === "arc.tree" && params.sessionKey === "agent:main:other") {
      return { ok: true, payload: { ok: true, rootKey: "agent:main:other", sessions: [{ ...TREE.sessions[0], key: "agent:main:other", title: "Other arc" }] } };
    }
    if (method === "arc.tree") return { ok: true, payload: params.limit === 1 ? { ...TREE, sessions: TREE.sessions.slice(0, 1) } : TREE };
    if (method === "arc.waiting") {
      return { ok: true, payload: { ok: true, rootKey: LEAD, truncated: false, items: [{ id: 9, note: "Which logo?", label: "designer", divisionName: "Brand", status: "waiting", urgency: "major", since: 1_700_000_000_000 }] } };
    }
    return { ok: false, error: { code: "UNKNOWN", message: "unknown" } };
  });
  return {
    request,
    status: "connected",
    on: (event: string, fn: (payload: unknown) => void) => {
      (events[event] ??= []).push(fn);
      return () => {};
    },
    onStatus: () => () => {},
    emit: (event: string, payload: unknown) => events[event]?.forEach((fn) => fn(payload)),
  };
}

function start(search: string) {
  window.history.replaceState(null, "", `/${search}`);
  document.body.innerHTML = new DOMParser().parseFromString(file("index.html"), "text/html").body.innerHTML;
  const gw = fakeGateway();
  (window as unknown as { PlayerOne: unknown }).PlayerOne = { connect: () => Promise.resolve(gw) };
  new Function(file("render.js"))();
  new Function(file("app.js"))();
  return gw;
}

/** Lets the app's promise chains run out: it waits on nothing but the fake gateway's answers. */
async function settle() {
  for (let i = 0; i < 100; i += 1) await Promise.resolve();
}

const treeReads = (gw: ReturnType<typeof fakeGateway>) => gw.request.mock.calls.filter(([method, params]) => method === "arc.tree" && params.limit !== 1).length;

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
  delete (window as unknown as Record<string, unknown>).PlayerOne;
  delete (window as unknown as Record<string, unknown>).ArcLiveRender;
});

describe("the live arc app", () => {
  it("is found", () => {
    expect(Object.keys(FILES)).toHaveLength(3);
  });

  it("shows the arc it was opened with: its tree of chats under each other, and what waits", async () => {
    const gw = start(`?chat=${encodeURIComponent(WORKER)}`);
    await settle();
    expect(gw.request).toHaveBeenCalledWith("arc.tree", { sessionKey: WORKER, limit: 300 });
    expect(gw.request).toHaveBeenCalledWith("arc.waiting", { sessionKey: WORKER, limit: 50 });
    expect(document.getElementById("arc-title")?.textContent).toBe("Lead chat");
    const top = document.querySelector("#tree > li") as HTMLElement;
    expect(top.textContent).toContain("Lead chat");
    expect(top.textContent).toContain("Planning the launch");
    expect(top.querySelector("ul > li")?.textContent).toContain("designer");
    expect(top.querySelector("ul > li")?.textContent).toContain("worker · Brand · done");
    expect(document.getElementById("waiting")?.textContent).toContain("Which logo?");
    expect(document.getElementById("waiting-heading")?.textContent).toBe("Waiting (1)");
    expect(document.getElementById("connection")?.textContent).toBe("Live");
  });

  it("writes agents' words as text, never as markup", async () => {
    start(`?chat=${encodeURIComponent(LEAD)}`);
    await settle();
    expect(document.querySelector("#tree img")).toBeNull();
    expect(document.getElementById("tree")?.textContent).toContain("<img src=x onerror=alert(1)>");
  });

  it("offers the arcs that wrote recently as a choice, once each, and shows the one chosen", async () => {
    const gw = start("");
    await settle();
    const select = document.getElementById("arc-select") as HTMLSelectElement;
    // Live on host.example.com, 22 Nov 2026: a Claude Code session main started wrote nothing to the journal itself, so its tree
    // was never offered. The runtime's own rows count.
    expect(gw.request).toHaveBeenCalledWith("journal.query", { limit: 100, runtime: true });
    expect([...select.options].map((option) => [option.value, option.textContent])).toEqual([
      [LEAD, "Lead chat"],
      ["agent:main:other", "Other arc"],
      [QUIET, "Quiet chat"],
    ]);
    expect((document.getElementById("choose") as HTMLElement).hidden).toBe(false);
    expect(gw.request).toHaveBeenCalledWith("arc.tree", { sessionKey: LEAD, limit: 300 });
    select.value = "agent:main:other";
    select.dispatchEvent(new Event("change"));
    await settle();
    expect(gw.request).toHaveBeenCalledWith("arc.tree", { sessionKey: "agent:main:other", limit: 300 });
  });

  it("reads again when its own arc changes, and not for another arc's", async () => {
    const gw = start(`?chat=${encodeURIComponent(LEAD)}`);
    await settle();
    const before = treeReads(gw);
    gw.emit("arc.changed", { what: "journal", rootKey: "agent:main:other", sessionKey: "agent:main:x", divisionIds: [], entry: {} });
    gw.emit("arc.changed", { what: "session", sessionKey: "agent:main:x", reason: "run" });
    vi.advanceTimersByTime(1_000);
    await settle();
    expect(treeReads(gw)).toBe(before);
    gw.emit("arc.changed", { what: "session", sessionKey: WORKER, reason: "status-line" });
    gw.emit("arc.changed", { what: "journal", rootKey: LEAD, sessionKey: WORKER, divisionIds: [], entry: {} });
    vi.advanceTimersByTime(1_000);
    await settle();
    expect(treeReads(gw)).toBe(before + 1);
  });
});
