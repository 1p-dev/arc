import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { arcLiveFile, clearArcLiveGlobals, runArcLiveScripts } from "./arc-live.test-helpers";
import type { OrgNode, Page } from "./arc-live-org.test-helpers";
import { NOW, MIN, ROOT, PLANNER, ARC_LEAD, UI_LEAD, CODER, DESIGNER, BRAND_LEAD, ARC, UI, BRAND, MARKUP, CODER_NOTE, session, TREE, ENTRIES, READ, readWith, OPS, OPS_ROOT, OPS_LEAD, OPS_TEAM, DOTS, SLASH, WRITER, IDS, OPS_READ } from "./arc-live-org.test-helpers";
import { fakeChart, fakeResizeObserver, mountOrg, shape, all, ids, panel, heading, titleLink, rowNames, rowLinks, lit, button, shownText, openButtons, typeIn } from "./arc-live-org.test-helpers";

/**
 * The live arc's Organization tab (`runtime/assets/apps/arc-live/org.js`, its tree from `org-tree.js`), run over a fake
 * of Arc's org chart for apps (`PlayerOneUI.orgChart`), which records the nodes and options it is given, its `fit` and
 * `focus` calls, and draws each node as a button, and over a fake SDK. Frank's rules of 25 Nov 2026 are the spine: no id
 * anywhere, the agents' own faces, titles that are the click with no Open buttons, a chart that fits on open, the arc's
 * own chat alone on top, and a plain list with the same boxes when the chart did not load. What agents wrote stays text.
 */

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
  clearArcLiveGlobals();
});

describe("the live arc's Organization tab", () => {
  // Frank, 25 Nov 2026: the top row is the arc's own chat alone; the chats in no division sit under it with the divisions.
  it("draws the arc's own chat alone on top, its chats in no division and each division under it, a division's lead first", () => {
    const chart = fakeChart();
    const { page } = mountOrg();
    page.update(READ, NOW);
    expect(chart.orgChart).toHaveBeenCalledTimes(1);
    const { el, options } = chart.made[0];
    expect(page.el.contains(el)).toBe(true);
    expect(options).toMatchObject({ title: "Organization", focusId: ROOT, zoom: true });
    expect(typeof options.onOpenNode).toBe("function");
    expect(options.nodes.map((node) => node.id)).toEqual([ROOT]);
    expect(shape(options.nodes)).toEqual([
      {
        id: ROOT,
        children: [
          { id: PLANNER },
          { id: `division:${ARC}`, children: [{ id: ARC_LEAD }, { id: `division:${UI}`, children: [{ id: UI_LEAD }, { id: CODER }, { id: DESIGNER }] }] },
          { id: `division:${BRAND}`, children: [{ id: BRAND_LEAD }] },
        ],
      },
    ]);
  });

  it("names each chat, says its role and when it last spoke, its status line or latest entry, and warns of a halt or a block", () => {
    const chart = fakeChart();
    const { page } = mountOrg();
    page.update(READ, NOW);
    const node = (id: string) => {
      const found: OrgNode = { ...(chart.find(id) as OrgNode) };
      delete found.children;
      return found;
    };
    const face = "/__avatars__/main";
    expect(node(ROOT)).toEqual({ id: ROOT, label: "Northwind launch", sublabel: "Manager · 1 min ago", detail: "Showing the operator the launch plan", face });
    // No status line: the latest entry's headline, else its note's first sentence.
    expect(node(CODER)).toEqual({ id: CODER, label: "<b>Coder</b>", sublabel: "Worker · 6 min ago", detail: "Waiting on the build host.", warning: true, face });
    expect(node(DESIGNER)).toEqual({ id: DESIGNER, label: "Designer", sublabel: "Worker · 2 min ago", detail: MARKUP, face });
    expect(node(BRAND_LEAD)).toMatchObject({ label: "Brand manager", sublabel: "Manager · an hour ago", warning: true });
    // A division is no agent: it wears its name's first letter.
    expect(node(`division:${UI}`)).toEqual({ id: `division:${UI}`, label: "UI", sublabel: "2 running · 3 chats", detail: "Led by UI manager" });
    expect(node(`division:${ARC}`)).toMatchObject({ label: "Arc", sublabel: "1 running · 1 chat" });
  });

  // Frank, 25 Nov 2026: nothing that reaches him shows an id. A lead reads as "<Division> lead", a division by its name.
  it("names a lead by its division and role and a division by its name, and shows no id on a box, in the detail or the list", () => {
    const chart = fakeChart();
    const { page } = mountOrg();
    page.update(OPS_READ, NOW);
    expect(chart.find(OPS_LEAD)?.label).toBe("Ops lead");
    expect(chart.find(OPS_TEAM)?.label).toBe("ops chat");
    expect(chart.find(`division:${OPS}`)).toMatchObject({ label: "Ops", detail: "Led by Ops lead" });
    for (const node of all(chart.shown())) {
      for (const id of IDS) expect([node.id, id, [node.label, node.sublabel, node.detail].join(" ").includes(id)]).toEqual([node.id, id, false]);
    }
    chart.press(OPS_TEAM);
    expect(heading(page).textContent).toBe("ops chat");
    expect(panel(page).querySelector(".org-meta")?.textContent).toBe("Worker · Ops · reports to Ops lead");
    chart.press(`division:${OPS}`);
    expect(heading(page).textContent).toBe("Ops");
    expect(panel(page).querySelector(".org-meta")?.textContent).toBe("Division · led by Ops lead");
    expect(rowNames(panel(page))).toEqual(["Ops lead", "ops chat"]);
    typeIn(page, "ops");
    expect(rowNames(page.el.querySelector(".org-results"))).toEqual(["Ops", "Ops lead", "ops chat"]);
    for (const id of IDS) expect([id, shownText(page.el).includes(id)]).toEqual([id, false]);
  });

  // Frank, 25 Nov 2026: the agents' real faces, never letters where a picture can be had.
  it("gives each chat's box its agent's own picture by agent id, and none for an id that is a path", () => {
    const chart = fakeChart();
    const { page } = mountOrg();
    page.update(OPS_READ, NOW);
    expect([OPS_ROOT, OPS_LEAD, OPS_TEAM, WRITER].map((id) => chart.find(id)?.face)).toEqual(["/__avatars__/main", "/__avatars__/ops", "/__avatars__/ops", "/__avatars__/writer"]);
    // "..", "a/b" and a division: the name's first letter.
    expect([DOTS, SLASH, `division:${OPS}`].map((id) => chart.find(id)?.face)).toEqual([undefined, undefined, undefined]);
    chart.press(OPS_LEAD);
    expect(panel(page).querySelector(".org-face .av img")?.getAttribute("src")).toBe("/__avatars__/ops");
    chart.press(DOTS);
    expect(panel(page).querySelector(".org-face .av img")).toBeNull();
    expect(panel(page).querySelector(".org-face .av")?.textContent).toBe("PP");
    chart.press(`division:${OPS}`);
    expect([...panel(page).querySelectorAll(".org-row .av img")].map((img) => img.getAttribute("src"))).toEqual(["/__avatars__/ops", "/__avatars__/ops"]);
    const pictures = [...page.el.querySelectorAll("img")].map((img) => img.getAttribute("src") ?? "");
    expect(pictures.length).toBeGreaterThan(0);
    expect(pictures.every((src) => /^\/__avatars__\/(main|ops|writer)$/.test(src))).toBe(true);
  });

  it("keeps every node's id from read to read and hands a later read to the chart's own update", () => {
    const chart = fakeChart();
    const { page } = mountOrg();
    page.update(READ, NOW);
    const first = ids(chart.made[0].options.nodes);
    page.update(readWith(CODER, { statusLine: "Disk freed, building again", latestEntry: null }), NOW + MIN);
    expect(chart.orgChart).toHaveBeenCalledTimes(1);
    expect(chart.updates).toHaveLength(1);
    expect(ids(chart.updates[0])).toEqual(first);
    expect(chart.find(CODER)).toMatchObject({ detail: "Disk freed, building again", sublabel: "Worker · 7 min ago" });
    expect(chart.find(CODER)?.warning).toBeUndefined();
    expect(chart.destroyed()).toBe(0);
    // A read is no reason to move the view the person has.
    expect(chart.fits()).toBe(0);
  });

  // Frank, 25 Nov 2026: the chart fits on open. A chart made in a hidden tab has no size, so it is made, and fitted, on screen.
  it("makes the chart only once its tab is on screen, fitted to its box, and fits it again each time the tab is shown", () => {
    const chart = fakeChart();
    const { page } = mountOrg();
    page.el.hidden = true;
    page.update(READ, NOW);
    page.update(readWith(PLANNER, { title: "Launch planner" }), NOW);
    expect(chart.orgChart).not.toHaveBeenCalled();
    page.el.hidden = false;
    page.shown();
    expect(chart.orgChart).toHaveBeenCalledTimes(1);
    expect(chart.made[0].options.fit).toBe(true);
    expect(chart.find(PLANNER)?.label).toBe("Launch planner");
    expect(chart.fits()).toBe(0);
    // Another tab, and back: the map is fitted to the room it has again.
    page.el.hidden = true;
    page.el.hidden = false;
    page.shown();
    expect(chart.fits()).toBe(1);
    expect(chart.orgChart).toHaveBeenCalledTimes(1);
    // The stage is given a height for the chart to fill: the window below its top, 320px at least.
    expect(parseFloat((page.el.querySelector(".org-stage") as HTMLElement).style.getPropertyValue("--fill"))).toBeGreaterThanOrEqual(320);
    expect(page.el.querySelector(".org-hint")?.textContent).toBe("Drag to pan · scroll to zoom · click a box for its detail");
  });

  it("fits the map again when its stage changes size, and not for the size it was made or shown at", () => {
    const resize = fakeResizeObserver();
    const chart = fakeChart();
    const { page } = mountOrg();
    const stage = page.el.querySelector(".org-stage") as HTMLElement;
    page.update(READ, NOW);
    resize(stage, 1200, 700);
    expect(chart.fits()).toBe(0);
    resize(stage, 1200, 700);
    expect(chart.fits()).toBe(0);
    // The window or the side panel it sits in grew.
    resize(stage, 900, 700);
    expect(chart.fits()).toBe(1);
    // Hidden behind another tab its stage has no size; shown again, shown() fits it, once.
    page.el.hidden = true;
    resize(stage, 0, 0);
    page.el.hidden = false;
    resize(stage, 900, 700);
    expect(chart.fits()).toBe(1);
    page.shown();
    expect(chart.fits()).toBe(2);
  });

  // Frank, 25 Nov 2026: titles are the click. A press on a box opens its detail; the name there opens its chat.
  it("opens a press on a chat as its detail, whose name opens the chat, with no Open button anywhere", () => {
    const chart = fakeChart();
    const { page, sdk } = mountOrg();
    page.update(READ, NOW);
    expect(panel(page).hidden).toBe(true);
    chart.press(CODER);
    const detail = panel(page);
    expect(detail.hidden).toBe(false);
    expect(sdk.openChat).not.toHaveBeenCalled();
    // The face is the agent's own picture over the name's initials: of "<b>Coder</b>", the letters "b" and "C".
    expect(detail.querySelector(".org-face .av")?.textContent).toBe("BC");
    expect(detail.querySelector(".org-face .av img")?.getAttribute("src")).toBe("/__avatars__/main");
    const title = titleLink(page) as HTMLButtonElement;
    // A native button, so Enter and Space open the chat from it, and focus is on it once the detail opens.
    expect([title.tagName, title.type, title.textContent, heading(page).textContent]).toEqual(["BUTTON", "button", "<b>Coder</b>", "<b>Coder</b>"]);
    expect(document.activeElement).toBe(title);
    title.click();
    expect(sdk.openChat.mock.calls).toEqual([[CODER]]);
    expect(detail.querySelector(".org-meta")?.textContent).toBe("Worker · UI · reports to UI manager");
    expect((detail.querySelector(".org-status") as HTMLElement).hidden).toBe(true);
    expect(detail.querySelector(".org-latest .hl")?.textContent).toBe("Waiting on the build host.");
    expect(detail.querySelector(".org-latest .note")?.textContent).toBe(CODER_NOTE);
    // When it was written is said as a person says it, the exact moment on hover.
    expect(detail.querySelector(".org-latest .when")?.textContent).toBe("blocked · 3 min ago");
    expect(detail.querySelector(".org-latest .when time")?.getAttribute("datetime")).toBe(new Date(NOW - 3 * MIN).toISOString());
    expect(detail.querySelector(".org-sess .org-lh")?.textContent).toBe("Sessions0");
    expect(rowNames(detail.querySelector(".org-sess"))).toEqual([]);
    expect(detail.querySelector(".org-sess > p.quiet")?.textContent).toBe("No sessions under this one.");
    expect(openButtons(page.el)).toEqual([]);

    // Another node: the same panel, its own detail. A headline the journal has stands in for the first sentence.
    chart.press(DESIGNER);
    expect(titleLink(page)?.textContent).toBe("Designer");
    expect(detail.querySelector(".org-status")?.textContent).toBe(MARKUP);
    expect(detail.querySelector(".org-latest .hl")?.textContent).toBe("Mockup B open");
    expect(detail.querySelector(".org-latest .when")?.textContent).toContain("finished · 2 min ago");
  });

  it("lists the sessions under a chat, each name opening its own chat, and says when the tree has no entry from it", () => {
    const chart = fakeChart();
    const { page, sdk } = mountOrg();
    page.update(READ, NOW);
    chart.press(ROOT);
    const detail = panel(page);
    expect(detail.querySelector(".org-meta")?.textContent).toBe("Manager");
    expect(detail.querySelector(".org-status")?.textContent).toBe("Showing the operator the launch plan");
    expect((detail.querySelector(".org-latest") as HTMLElement).hidden).toBe(true);
    expect([...detail.querySelectorAll(".org-pb > .quiet")].filter((p) => !(p as HTMLElement).hidden).map((p) => p.textContent)).toEqual(["No journal entry from this chat yet."]);
    expect(detail.querySelector(".org-sess .count")?.textContent).toBe("3");
    expect(rowNames(detail.querySelector(".org-sess"))).toEqual(["Planner", "Arc lead", "Brand manager"]);
    // Each row's one control is its name: a title, never a button of its own beside it.
    expect(rowLinks(detail.querySelector(".org-sess")).map((link) => link.textContent)).toEqual(["Planner", "Arc lead", "Brand manager"]);
    expect([...detail.querySelectorAll(".org-sess .org-row button")]).toHaveLength(3);
    rowLinks(detail.querySelector(".org-sess"))[0].click();
    expect(sdk.openChat).toHaveBeenLastCalledWith(PLANNER);
    titleLink(page)?.click();
    expect(sdk.openChat).toHaveBeenLastCalledWith(ROOT);
    expect(openButtons(page.el)).toEqual([]);
  });

  it("opens a division as its chats, lead first, and its name opens its lead's chat", () => {
    const chart = fakeChart();
    const { page, sdk } = mountOrg();
    page.update(READ, NOW);
    chart.press(`division:${UI}`);
    const detail = panel(page);
    expect(heading(page).textContent).toBe("UI");
    expect(detail.querySelector(".org-meta")?.textContent).toBe("Division · led by UI manager");
    expect(detail.querySelector(".org-status")?.textContent).toBe("2 running · 3 chats");
    expect(detail.querySelector(".org-sess .org-lh")?.textContent).toBe("Chats3");
    expect(rowNames(detail.querySelector(".org-sess"))).toEqual(["UI manager", "<b>Coder</b>", "Designer"]);
    titleLink(page)?.click();
    expect(sdk.openChat.mock.calls).toEqual([[UI_LEAD]]);
    rowLinks(detail.querySelector(".org-sess"))[2].click();
    expect(sdk.openChat).toHaveBeenLastCalledWith(DESIGNER);
  });

  it("keeps a division's name as plain text when its lead is not in the arc, with focus on the heading", () => {
    const chart = fakeChart();
    const { page } = mountOrg();
    page.update({ ...READ, tree: { ...TREE, divisions: TREE.divisions.map((d) => (d.id === BRAND ? { ...d, leadKey: null } : d)) } }, NOW);
    chart.press(`division:${BRAND}`);
    expect(titleLink(page)).toBeNull();
    expect(heading(page).textContent).toBe("Brand");
    expect(document.activeElement).toBe(heading(page));
    expect(panel(page).querySelector(".org-meta")?.textContent).toBe("Division");
  });

  it("closes the detail on Escape and on its close button, and gives focus back to what opened it", () => {
    const chart = fakeChart();
    const { page } = mountOrg();
    page.update(READ, NOW);
    const box = page.el.querySelector(`[data-org-chart-node="${ROOT}"]`) as HTMLButtonElement;
    box.focus();
    chart.press(ROOT);
    expect(page.el.querySelector(".org-stage")?.hasAttribute("data-open")).toBe(true);
    document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(panel(page).hidden).toBe(true);
    expect(page.el.querySelector(".org-stage")?.hasAttribute("data-open")).toBe(false);
    expect(document.activeElement).toBe(box);
    chart.press(PLANNER);
    expect(panel(page).hidden).toBe(false);
    (panel(page).querySelector('button[aria-label="Close"]') as HTMLButtonElement).click();
    expect(panel(page).hidden).toBe(true);
  });

  it("keeps the open detail up to date with each read, and says so when its chat has left the arc", () => {
    const chart = fakeChart();
    const { page } = mountOrg();
    page.update(READ, NOW);
    chart.press(PLANNER);
    page.update(readWith(PLANNER, { statusLine: "Drafting the week" }), NOW);
    expect(panel(page).querySelector(".org-status")?.textContent).toBe("Drafting the week");
    page.update({ ...READ, tree: { ...TREE, sessions: TREE.sessions.filter((s) => s.key !== PLANNER) } }, NOW);
    expect(panel(page).hidden).toBe(false);
    // The name stays, as text: it is no way into a chat that has gone.
    expect(heading(page).textContent).toBe("Planner");
    expect(titleLink(page)).toBeNull();
    const gone = [...panel(page).children].find((child) => child.classList.contains("quiet")) as HTMLElement;
    expect(gone.hidden).toBe(false);
    expect(gone.textContent).toBe("This is no longer in the arc.");
    expect((panel(page).querySelector(".org-pb") as HTMLElement).hidden).toBe(true);
  });

  it("finds agents, divisions and words from a chat, lists them, lights them on the map and brings one into view when pressed", () => {
    const chart = fakeChart();
    const { page, sdk } = mountOrg();
    page.update(READ, NOW);
    const results = page.el.querySelector(".org-results") as HTMLElement;
    const input = page.el.querySelector(".org-search") as HTMLInputElement;
    expect(input.placeholder).toBe("Search agents, sessions, chats");
    expect(results.hidden).toBe(true);

    typeIn(page, "brand");
    expect(results.hidden).toBe(false);
    expect(results.querySelector(".org-found")?.textContent).toBe("2 results · matching agents are lit on the map");
    expect(rowNames(results)).toEqual(["Brand", "Brand manager"]);
    const selector = lit(page).split(" {")[0];
    expect([...document.querySelectorAll(selector)].map((node) => node.getAttribute("data-org-chart-node"))).toEqual([`division:${BRAND}`, BRAND_LEAD]);

    // A word from a chat's latest entry.
    typeIn(page, "  OUT of   disk ");
    expect(rowNames(results)).toEqual(["<b>Coder</b>"]);
    expect(results.querySelector(".org-found")?.textContent).toBe("1 result · matching agents are lit on the map");
    expect(lit(page)).toContain(`[data-org-chart-node="${CODER}"]`);
    rowLinks(results)[0].click();
    expect(panel(page).hidden).toBe(false);
    expect(heading(page).textContent).toBe("<b>Coder</b>");
    expect(chart.focused).toEqual([CODER]);
    // A result opens the detail, never the chat itself.
    expect(sdk.openChat).not.toHaveBeenCalled();

    button(results, "Clear").click();
    expect(input.value).toBe("");
    expect(results.hidden).toBe(true);
    expect(lit(page)).toBe("");
    expect(chart.orgChart).toHaveBeenCalledTimes(1);
  });

  it("says when nothing matches, and lights nothing", () => {
    fakeChart();
    const { page } = mountOrg();
    page.update(READ, NOW);
    typeIn(page, "zebra");
    const results = page.el.querySelector(".org-results") as HTMLElement;
    expect(results.querySelector(".org-found")?.textContent).toBe("Nothing matches “zebra”. Try an agent, a division or a word from a chat.");
    expect(rowNames(results)).toEqual([]);
    expect(lit(page)).toBe("");
  });

  it("without Arc's chart, says calmly the map could not be drawn here and lists the same boxes, which open the same detail", () => {
    const { page, sdk } = mountOrg();
    page.update(READ, NOW);
    const calm = page.el.querySelector(".org-calm") as HTMLElement;
    expect(calm.hidden).toBe(false);
    expect(calm.textContent).toBe("The map could not be drawn here.");
    expect((page.el.querySelector(".org-hint") as HTMLElement).hidden).toBe(true);
    const list = page.el.querySelector(".org-plain") as HTMLElement;
    expect(list.hidden).toBe(false);
    expect(rowNames(list)).toEqual(["Northwind launch", "Planner", "Arc", "Arc lead", "UI", "UI manager", "<b>Coder</b>", "Designer", "Brand", "Brand manager"]);
    expect([...list.querySelectorAll("li")].map((row) => (row as HTMLElement).style.getPropertyValue("--d"))).toEqual(["0", "1", "1", "2", "2", "3", "3", "3", "1", "2"]);
    // The chats wear their agents' faces; the divisions their initials.
    expect(list.querySelectorAll(".org-row .av img")).toHaveLength(7);

    typeIn(page, "designer");
    expect(page.el.querySelector(".org-found")?.textContent).toBe("1 result · matching agents are lit in the list");
    expect([...document.querySelectorAll(lit(page).split(" {")[0])].map((node) => node.querySelector(".n")?.textContent)).toEqual(["Designer"]);
    // A name in the list is a press on its box: its detail, whose own name opens the chat.
    rowLinks(list)[2].click();
    expect(heading(page).textContent).toBe("Arc");
    expect(sdk.openChat).not.toHaveBeenCalled();
    titleLink(page)?.click();
    expect(sdk.openChat.mock.calls).toEqual([[ARC_LEAD]]);
    expect(openButtons(page.el)).toEqual([]);
  });

  it("falls back to the plain list when the chart throws as it is made", () => {
    (window as unknown as { PlayerOneUI: unknown }).PlayerOneUI = {
      orgChart: () => {
        throw new Error("no React here");
      },
    };
    const { page } = mountOrg();
    page.update(READ, NOW);
    expect(page.el.querySelector(".org-calm")?.textContent).toBe("The map could not be drawn here.");
    expect(rowNames(page.el.querySelector(".org-plain"))).toHaveLength(10);
  });

  it("says calmly what it is waiting for, and an arc with no chats", () => {
    fakeChart();
    const { page } = mountOrg();
    const calm = page.el.querySelector(".org-calm") as HTMLElement;
    expect(calm.textContent).toBe("Reading the arc…");
    page.update({ ...READ, tree: { rootKey: null, sessions: [], divisions: [], truncated: false } }, NOW);
    expect(calm.textContent).toBe("No chats in this arc yet.");
    expect(calm.hidden).toBe(false);
  });

  it("makes a new chart for another arc, fitted to its own tree", () => {
    const chart = fakeChart();
    const { page } = mountOrg();
    page.update(READ, NOW);
    chart.press(ROOT);
    const OTHER = "agent:main:other";
    page.update({ ...READ, tree: { rootKey: OTHER, sessions: [session(OTHER, null, { depth: 0, title: "Other arc" })], divisions: [], truncated: false } }, NOW);
    expect(chart.destroyed()).toBe(1);
    expect(chart.orgChart).toHaveBeenCalledTimes(2);
    expect(chart.made[1].options).toMatchObject({ focusId: OTHER, fit: true });
    expect(panel(page).hidden).toBe(true);
  });

  it("writes agents' words as text, never as markup, and keeps a key in its own selector", () => {
    const chart = fakeChart();
    const { page } = mountOrg();
    const ODD = 'agent:main:x"] , body { display: none } [x="\\';
    const odd = session(ODD, ROOT, { label: `${MARKUP} odd`, statusLine: "<script>alert(1)</script>" });
    page.update({ ...READ, tree: { ...TREE, sessions: [...TREE.sessions, odd] } }, NOW);
    for (const key of [CODER, DESIGNER, ODD]) {
      chart.press(key);
      expect(panel(page).querySelector("b, script")).toBeNull();
    }
    expect(heading(page).textContent).toBe(`${MARKUP} odd`);
    expect(panel(page).querySelector(".org-status")?.textContent).toBe("<script>alert(1)</script>");
    typeIn(page, "odd");
    expect(rowNames(page.el.querySelector(".org-results"))).toEqual([`${MARKUP} odd`]);
    expect(page.el.textContent).toContain(MARKUP);
    expect(page.el.textContent).toContain("<b>Coder</b>");
    expect(page.el.querySelector("b, script")).toBeNull();
    // The only pictures are the agents' faces: the label's <img> is text.
    for (const img of [...page.el.querySelectorAll("img")]) expect([img.parentElement?.classList.contains("av"), img.getAttribute("src")]).toEqual([true, "/__avatars__/main"]);
    // The odd key's quotes and backslash are escapes inside the selector's one string: its only quotes are its own.
    expect((lit(page).match(/"/g) ?? []).length).toBe(2);
    expect(lit(page)).toContain("\\22 ");
    expect(lit(page)).toContain("\\5c ");
  });
});

describe("the Organization tab in the app", () => {
  /** The reads the app makes (`reads.js`), answered from the sample tree. */
  function fakeGateway() {
    const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === "journal.query" && params.sessionKey) return { ok: true, payload: { ok: true, entries: ENTRIES, nextCursor: null } };
      if (method === "journal.query") return { ok: true, payload: { ok: true, entries: [{ arc: ROOT, rootKey: ROOT }] } };
      if (method === "arc.tree") return { ok: true, payload: { ok: true, ...TREE, sessions: params.limit === 1 ? TREE.sessions.slice(0, 1) : TREE.sessions } };
      if (method === "arc.waiting") return { ok: true, payload: { ok: true, rootKey: ROOT, truncated: false, items: [] } };
      if (method === "arc.needs") return { ok: true, payload: { ok: true, rootKey: ROOT, truncated: false, items: [] } };
      return { ok: false, error: { code: "UNKNOWN", message: "unknown" } };
    });
    return { request, openChat: vi.fn(), open: vi.fn(), setView: vi.fn(), status: "connected", on: () => () => {}, onStatus: () => () => {} };
  }

  async function settle() {
    for (let i = 0; i < 100; i += 1) await Promise.resolve();
  }

  function start(search: string, gw = fakeGateway()) {
    window.history.replaceState(null, "", `/${search}`);
    document.body.innerHTML = new DOMParser().parseFromString(arcLiveFile("index.html"), "text/html").body.innerHTML;
    (window as unknown as { PlayerOne: unknown }).PlayerOne = { connect: () => Promise.resolve(gw) };
    runArcLiveScripts();
    return gw;
  }

  it("stands in the Organization tab, draws the arc when the tab is shown, fits it each time, and opens its chats by name", async () => {
    const chart = fakeChart();
    const gw = start(`?chat=${encodeURIComponent(ROOT)}`);
    await settle();
    const tabs = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    const page = document.getElementById("panel-organization") as HTMLElement;
    expect(page.classList.contains("org")).toBe(true);
    expect(page.getAttribute("role")).toBe("tabpanel");
    // Hidden behind Now: no chart until its tab is shown.
    expect(chart.orgChart).not.toHaveBeenCalled();
    (document.getElementById("tab-organization") as HTMLButtonElement).click();
    expect(page.hidden).toBe(false);
    expect(chart.orgChart).toHaveBeenCalledTimes(1);
    expect(chart.made[0].options).toMatchObject({ fit: true });
    expect(chart.made[0].options.nodes.map((node) => node.id)).toEqual([ROOT]);
    tabs[0].click();
    tabs[1].click();
    expect(chart.fits()).toBe(1);
    chart.press(ARC_LEAD);
    titleLink({ el: page } as Page)?.click();
    expect(gw.openChat.mock.calls).toEqual([[ARC_LEAD]]);
    expect(openButtons(document)).toEqual([]);
  });

  it("opens at the Organization tab its address names and draws the arc there as soon as it is read", async () => {
    const chart = fakeChart();
    start(`?chat=${encodeURIComponent(ROOT)}&tab=organization`);
    await settle();
    expect((document.getElementById("panel-organization") as HTMLElement).hidden).toBe(false);
    expect((document.getElementById("panel-now") as HTMLElement).hidden).toBe(true);
    expect(chart.orgChart).toHaveBeenCalledTimes(1);
    expect(chart.made[0].options.fit).toBe(true);
  });
});
