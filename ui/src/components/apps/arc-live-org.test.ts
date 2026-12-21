import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { arcLiveFile, clearArcLiveGlobals, runArcLiveScripts } from "./arc-live.test-helpers";
import type { Page } from "./arc-live-org.test-helpers";
import { NOW, MIN, ROOT, PLANNER, ARC_LEAD, UI_LEAD, CODER, DESIGNER, BRAND_LEAD, ARC, UI, BRAND, MARKUP, session, TREE, ENTRIES, READ, readWith, OPS, OPS_READ, IDS } from "./arc-live-org.test-helpers";
import { COMPANY, MAP_ANSWER, fakeSdk, settle, mountOrg, fakeResizeObserver, nodeIds, nodeOf, under, nodeText, pressNode } from "./arc-live-org.test-helpers";
import { panel, heading, titleLink, rowNames, rowLinks, lit, shownText, openButtons, typeIn, pressCard, figuresOf } from "./arc-live-org.test-helpers";
import { CROWD, crowdedRead } from "./arc-live-org.test-helpers";

/**
 * The live arc's Organization tab (`runtime/assets/apps/arc-live/org.js`, its picture from `org-tree.js`): a diagram of
 * the arc, not of its workers. Frank's words of 27 Nov 2026 are the spine (23:09): "a list of divisions, with the lead
 * agent only shown .. it should clearly show the arcs, and what divisions they in turn connect to .. status on each
 * division (how many active tasks / workers etc)"; and of the frame (23:11): "correctly located in the layout of the
 * page, but no border or margin of its own". His rules of 25 Nov hold too: no id anywhere, the agents' own faces, and
 * titles that are the click, with no Open buttons. What agents wrote stays text.
 */

const division = (id: string) => `division:${id}`;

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

describe("the live arc's Organization tab, a diagram of the arc", () => {
  it("draws the arc's own chat on top, one node per division under it and a division under another nested in it, and no worker on the map", () => {
    const { page } = mountOrg();
    page.update(READ, NOW);
    expect(nodeIds(page.el)).toEqual([ROOT, division(ARC), division(UI), division(BRAND)]);
    expect(under(page.el, ROOT)).toEqual([division(ARC), division(BRAND)]);
    expect(under(page.el, division(ARC))).toEqual([division(UI)]);
    for (const worker of [PLANNER, CODER, DESIGNER, UI_LEAD, ARC_LEAD]) expect(nodeOf(page.el, worker)).toBeNull();
  });

  // Frank, 28 Nov 2026, 08:44: "I don't want to see the 0s", and the time as "4h ago", not "yesterday 23:21".
  it("shows each division's lead alone, and its status: the tasks under way, how many of its chats are at work, and when it was last active, leaving out a count of none", () => {
    const { page } = mountOrg();
    page.update(READ, NOW);
    // The coder's task t7 is blocked, so it is under way; the designer's finished. Both run, the UI lead does not.
    expect(nodeText(page.el, division(UI))).toEqual({ name: "UI", lead: "UI manager", status: "1 task under way · 2 at work · 3 chats · active 2 min ago", serves: null });
    expect(nodeText(page.el, division(ARC))).toEqual({ name: "Arc", lead: "Arc lead", status: "1 at work · 1 chat · active 4 min ago", serves: null });
    // A halted lead is not at work.
    expect(nodeText(page.el, division(BRAND)).status).toBe("1 chat · active 1h ago");
    expect(nodeText(page.el, ROOT)).toEqual({ name: "Northwind launch", lead: null, status: "3 divisions · 1 task under way · 4 at work · active 1 min ago", serves: null });
    // The lead's own face, by its agent id, and a mark that says it is at work.
    const lead = nodeOf(page.el, division(ARC))?.querySelector(".og-lead") as HTMLElement;
    expect(lead.querySelector("img")?.getAttribute("src")).toBe("/__avatars__/main");
    expect(lead.querySelector(".dot.running")).not.toBeNull();
    expect(nodeOf(page.el, division(UI))?.querySelector(".og-lead .dot")).toBeNull();
  });

  it("leaves the tasks out of a status when no journal was read, rather than say none", () => {
    const { page } = mountOrg();
    page.update({ ...READ, entries: [] }, NOW);
    expect(nodeText(page.el, division(UI)).status).toBe("2 at work · 3 chats · active 2 min ago");
  });

  it("names a lead by its division and role and a division by its name, and shows no id on a node or in the detail", () => {
    const { page } = mountOrg();
    page.update(OPS_READ, NOW);
    expect(nodeText(page.el, division(OPS))).toMatchObject({ name: "Ops", lead: "Ops lead" });
    pressNode(page.el, division(OPS));
    const words = shownText(page.el);
    for (const id of IDS) expect(words).not.toContain(id);
  });

  it("draws a division the arc's map names that no session leads as one with no lead yet, with its filed tasks, and no other folder of the map", async () => {
    const sdk = fakeSdk({ "arc.records.list": MAP_ANSWER });
    const { page } = mountOrg(sdk);
    page.update(READ, NOW);
    await settle();
    expect(sdk.request).toHaveBeenCalledWith("arc.records.list", { sessionKey: ROOT, kind: "task", limit: 1 });
    expect(under(page.el, ROOT)).toEqual([division(ARC), division(BRAND), division(COMPANY)]);
    expect(nodeText(page.el, division(COMPANY))).toEqual({ name: "Company", lead: "No lead yet", status: "2 filed tasks", serves: null });
    expect(nodeOf(page.el, division(COMPANY))?.classList.contains("og-nolead")).toBe(true);
    // Arc's line names no folder: its areas are ground inside Arc, not divisions of their own.
    expect(nodeOf(page.el, "division:arc-ui-1a2b3c4d5e6f")).toBeNull();
    expect(nodeText(page.el, ROOT).status).toMatch(/^4 divisions · /);
    // Its detail: nobody to open, and no chats yet.
    pressNode(page.el, division(COMPANY));
    expect(titleLink(page)).toBeNull();
    expect(heading(page).textContent).toBe("Company");
    expect(panel(page).textContent).toContain("No chats in this division yet.");
  });

  it("says a division serves every other, as the map says, and draws the arc with room for its rail", async () => {
    const { page } = mountOrg(fakeSdk({ "arc.records.list": MAP_ANSWER }));
    page.update(READ, NOW);
    await settle();
    expect(nodeText(page.el, division(BRAND)).serves).toBe("Serves every division");
    expect(nodeText(page.el, division(ARC)).serves).toBeNull();
    expect(nodeOf(page.el, ROOT)?.parentElement?.classList.contains("og-railed")).toBe(true);
  });

  it("says whom a division serves by name when the map names them, and never an id it does not hold", async () => {
    const map = { ...MAP_ANSWER, serves: [{ division: BRAND, serves: [UI, "nowhere-0123456789ab"] }] };
    const { page } = mountOrg(fakeSdk({ "arc.records.list": map }));
    page.update(READ, NOW);
    await settle();
    expect(nodeText(page.el, division(BRAND)).serves).toBe("Serves UI");
  });

  // Where the tree does not fit across (the diagram is wider than its room), it is drawn as an indented list.
  it("draws an indented list where the tree does not fit: a line from a node's mark to each node under it, and a dashed rail from a division that serves to each it serves", async () => {
    const resize = fakeResizeObserver();
    const { page } = mountOrg(fakeSdk({ "arc.records.list": { ...MAP_ANSWER, repos: [], serves: [{ division: BRAND, serves: [ARC] }] } }));
    // Where the page drew each node: the arc at the top, each level 40px in, stacked 80px apart.
    const at: Record<string, { left: number; top: number }> = { [ROOT]: { left: 0, top: 0 }, [division(ARC)]: { left: 40, top: 80 }, [division(UI)]: { left: 80, top: 160 }, [division(BRAND)]: { left: 40, top: 240 } };
    const rect = (x: number, y: number, width: number, height: number) => ({ x, y, left: x, top: y, width, height, right: x + width, bottom: y + height, toJSON: () => ({}) }) as DOMRect;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this.classList.contains("og")) return rect(0, 0, 640, 320);
      const node = this.closest("[data-org-node]");
      const box = node ? at[node.getAttribute("data-org-node") ?? ""] : undefined;
      if (!box) return rect(0, 0, 0, 0);
      // A node is 400 by 64; its mark is the 32px square 12px in.
      return this === node ? rect(box.left, box.top, 400, 64) : rect(box.left + 12, box.top + 12, 32, 32);
    });
    const diagram = page.el.querySelector(".og") as HTMLElement;
    Object.defineProperty(diagram, "scrollWidth", { value: 640 });
    Object.defineProperty(diagram, "scrollHeight", { value: 320 });
    page.update(READ, NOW);
    await settle();
    resize(diagram, 640, 320);
    const paths = [...page.el.querySelectorAll(".og-lines path")].map((p) => ({ d: p.getAttribute("d"), serve: p.classList.contains("og-serve") }));
    expect(paths).toEqual([
      // The arc's mark is at x 28: down its left to the level of the Arc division's mark (y 108), round a corner, and
      // across to the Arc division's left edge.
      { d: "M28 64V100Q28 108 36 108H40", serve: false },
      { d: "M68 144V180Q68 188 76 188H80", serve: false },
      { d: "M28 64V260Q28 268 36 268H40", serve: false },
      // Brand serves Arc: a rail 14px right of the two, from Arc's middle to Brand's, a tick to each, a dot at Brand.
      { d: "M454 112V272M440 272H454M440 112H454", serve: true },
    ]);
    const dot = page.el.querySelector(".og-lines circle");
    expect([dot?.getAttribute("cx"), dot?.getAttribute("cy")]).toEqual(["440", "272"]);
    expect(diagram.dataset.mode).toBe("list");
  });

  // Frank, 28 Nov 2026, 08:44: "i wanted to keep the tree style".
  it("draws the tree where it fits: the arc on top, a line down from the middle of each node's foot, across, and into the top of each node under it, and a dashed rail under a row from a division to those it serves", async () => {
    const resize = fakeResizeObserver();
    const { page } = mountOrg(fakeSdk({ "arc.records.list": { ...MAP_ANSWER, repos: [], serves: [{ division: BRAND, serves: [ARC, UI] }] } }));
    // The arc centred on top, Arc and Brand side by side under it, UI under Arc: each row 32px below the last.
    const at: Record<string, { left: number; top: number; width: number; height: number }> = {
      [ROOT]: { left: 160, top: 0, width: 320, height: 80 },
      [division(ARC)]: { left: 100, top: 112, width: 200, height: 100 },
      [division(BRAND)]: { left: 340, top: 112, width: 200, height: 100 },
      [division(UI)]: { left: 100, top: 244, width: 200, height: 100 },
    };
    const rect = (x: number, y: number, width: number, height: number) => ({ x, y, left: x, top: y, width, height, right: x + width, bottom: y + height, toJSON: () => ({}) }) as DOMRect;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this.classList.contains("og")) return rect(0, 0, 640, 360);
      const node = this.closest("[data-org-node]");
      const box = node ? at[node.getAttribute("data-org-node") ?? ""] : undefined;
      return box ? rect(box.left, box.top, box.width, box.height) : rect(0, 0, 0, 0);
    });
    const diagram = page.el.querySelector(".og") as HTMLElement;
    Object.defineProperty(diagram, "scrollWidth", { value: 640 });
    Object.defineProperty(diagram, "clientWidth", { value: 640 });
    Object.defineProperty(diagram, "scrollHeight", { value: 360 });
    page.update(READ, NOW);
    await settle();
    resize(diagram, 640, 360);
    expect(diagram.dataset.mode).toBe("tree");
    const paths = [...page.el.querySelectorAll(".og-lines path")].map((p) => ({ d: p.getAttribute("d"), serve: p.classList.contains("og-serve") }));
    expect(paths).toEqual([
      // From the arc's foot (320, 80) down to 16px above Arc's top (once, for every node under it), then across with a
      // rounded corner, and down into Arc's top: the last stretch is a line of its own, in the node's colour.
      { d: "M320 80V96", serve: false },
      { d: "M320 96H210Q200 96 200 106", serve: false },
      { d: "M200 106V112", serve: false },
      // Under Arc, UI is straight below it: no corner.
      { d: "M200 212V228", serve: false },
      { d: "M200 228V244", serve: false },
      { d: "M320 96H430Q440 96 440 106", serve: false },
      { d: "M440 106V112", serve: false },
      // Brand serves Arc in its row (UI, a row further down, is reached through Arc): a rail 14px under the row, each
      // drop 14px right of the node's middle.
      { d: "M214 226H454M454 212V226M214 212V226", serve: true },
    ]);
    const dot = page.el.querySelector(".og-lines .og-serve-dot");
    expect([dot?.getAttribute("cx"), dot?.getAttribute("cy")]).toEqual(["454", "212"]);
    // A dot where a line leaves the arc's foot and where it meets each node's top, in that node's colour.
    const ends = [...page.el.querySelectorAll(".og-lines .og-end")].map((c) => [c.getAttribute("cx"), c.getAttribute("cy")]);
    expect(ends).toEqual([["320", "80"], ["200", "112"], ["200", "212"], ["200", "244"], ["440", "112"]]);
    for (const drop of page.el.querySelectorAll(".og-lines .og-drop")) expect((drop as SVGElement).style.getPropertyValue("--dh")).toMatch(/^\d+$/);
  });

  it("draws every arc that wrote lately, the one on screen first, each from its own tree, and leaves out a chat with helpers and no division", async () => {
    const other = { ...OPS_READ.tree };
    const plain = { rootKey: "agent:main:solo", truncated: false, divisions: [], sessions: [session("agent:main:solo", null, { depth: 0, title: "A chat with a helper" })] };
    const sdk = fakeSdk({ "arc.tree": (params) => ({ ok: true, ...(params.sessionKey === other.rootKey ? other : plain) }) });
    const arcs = [
      { key: other.rootKey, name: "Northwind launch" },
      { key: ROOT, name: "This arc" },
      { key: "agent:main:solo", name: "Solo" },
    ];
    const { page } = mountOrg(sdk, arcs);
    page.update(READ, NOW);
    await settle();
    // Asked once for each other arc, never again for the one on screen.
    expect(sdk.request.mock.calls.filter((call) => call[0] === "arc.tree").map((call) => call[1].sessionKey)).toEqual([other.rootKey, "agent:main:solo"]);
    const tops = [...page.el.querySelectorAll(".og-arcs > .og-item > [data-org-node]")].map((node) => node.getAttribute("data-org-node"));
    expect(tops).toEqual([ROOT, other.rootKey]);
    expect(page.el.querySelector(".og-arcs")?.classList.contains("og-many")).toBe(true);
    expect(nodeOf(page.el, ROOT)?.classList.contains("og-here")).toBe(true);
    expect(nodeOf(page.el, other.rootKey)?.classList.contains("og-here")).toBe(false);
    expect(under(page.el, other.rootKey)).toEqual([division(OPS)]);
    // An arc not on screen has no journal read here: its status says what its tree knows.
    expect(nodeText(page.el, division(OPS)).status).toBe("2 chats · active 5 min ago");
  });

  it("reads the map and the other arcs once a minute at most, and at once for another arc", async () => {
    const sdk = fakeSdk({ "arc.records.list": MAP_ANSWER });
    const { page } = mountOrg(sdk);
    const maps = () => sdk.request.mock.calls.filter((call) => call[0] === "arc.records.list").length;
    page.update(READ, NOW);
    await settle();
    page.update(READ, NOW);
    page.shown();
    await settle();
    expect(maps()).toBe(1);
    vi.setSystemTime(NOW + 61_000);
    page.update(READ, NOW + 61_000);
    await settle();
    expect(maps()).toBe(2);
    expect(nodeOf(page.el, division(COMPANY))).not.toBeNull();
    // Another arc: the map read for the first is not drawn in it, and its own is read at once.
    page.update(OPS_READ, NOW + 62_000);
    expect(nodeOf(page.el, division(COMPANY))).toBeNull();
    await settle();
    expect(sdk.request.mock.calls.at(-1)).toEqual(["arc.records.list", { sessionKey: OPS_READ.tree.rootKey, kind: "task", limit: 1 }]);
  });

  it("draws the arc from its tree alone when its map cannot be read", async () => {
    const { page } = mountOrg(fakeSdk({ "arc.records.list": { ok: false, code: "no_record_repo", message: "No records repo." } }));
    page.update(READ, NOW);
    await settle();
    expect(nodeIds(page.el)).toEqual([ROOT, division(ARC), division(UI), division(BRAND)]);
    expect(nodeText(page.el, division(BRAND)).serves).toBeNull();
  });

  it("reads nothing of its own while its tab is hidden", async () => {
    const sdk = fakeSdk({ "arc.records.list": MAP_ANSWER });
    const { page } = mountOrg(sdk);
    const tab = document.createElement("div");
    tab.hidden = true;
    document.body.appendChild(tab);
    tab.appendChild(page.el);
    page.update(READ, NOW);
    await settle();
    expect(sdk.request).not.toHaveBeenCalled();
    tab.hidden = false;
    page.shown();
    await settle();
    expect(sdk.request).toHaveBeenCalledTimes(1);
  });

  // Frank, 28 Nov 2026, 09:00: "the panel itself leads to the session, the avatar and name of agent leads to the agent".
  it("opens a lead's chat from its card, and its agent from the lead's face or name; the arc's card its chat, and its face or name its agent", () => {
    const { page, sdk } = mountOrg();
    page.update(READ, NOW);
    const lead = nodeOf(page.el, division(UI))?.querySelector(".og-lead button.og-who") as HTMLButtonElement;
    expect(lead.title).toBe("Open agent: UI manager");
    (lead.querySelector(".og-ln") as HTMLElement).click();
    (lead.querySelector(".av") as HTMLElement).click();
    pressCard(page.el, division(UI));
    const arc = nodeOf(page.el, ROOT)?.querySelector("button.og-who-arc") as HTMLButtonElement;
    expect(arc.title).toBe("Open agent: Northwind launch");
    (arc.querySelector(".og-name") as HTMLElement).click();
    (arc.querySelector(".av") as HTMLElement).click();
    pressCard(page.el, ROOT);
    // A chat for the card, an agent for the face and the name, and no detail between.
    expect(sdk.open.mock.calls).toEqual([["agent", "main"], ["agent", "main"], ["agent", "main"], ["agent", "main"]]);
    expect(sdk.openChat.mock.calls).toEqual([[UI_LEAD], [ROOT]]);
    expect(panel(page).hidden).toBe(true);
    // The whole card is the one button that covers it, named for what it opens; the lead and the count of chats are above it.
    const hit = nodeOf(page.el, division(UI))?.querySelector(".og-hit") as HTMLButtonElement;
    expect(hit.getAttribute("aria-label")).toBe("UI: open UI manager's chat");
    expect(nodeOf(page.el, ROOT)?.querySelector(".og-hit")?.getAttribute("aria-label")).toBe("Open the chat");
    expect(nodeOf(page.el, division(UI))?.querySelectorAll(".og-hit")).toHaveLength(1);
  });

  it("opens the agent a lead's key names when the tree gives no agent id, and a division with no lead as its detail", async () => {
    const { page, sdk } = mountOrg(fakeSdk({ "arc.records.list": MAP_ANSWER }));
    page.update({ ...READ, tree: { ...TREE, sessions: TREE.sessions.map((s) => (s.key === UI_LEAD ? { ...s, agentId: "" } : s)) } }, NOW);
    await settle();
    // The key still names the agent (`agent:<id>:…`), so it is the agent that opens.
    (nodeOf(page.el, division(UI))?.querySelector(".og-lead button.og-who") as HTMLButtonElement).click();
    expect(sdk.open.mock.calls).toEqual([["agent", "main"]]);
    pressCard(page.el, division(COMPANY));
    expect(panel(page).hidden).toBe(false);
    expect(heading(page).textContent).toBe("Company");
    expect(sdk.openChat).not.toHaveBeenCalled();
  });

  it("opens a division as its people and chats, lead first then the running by latest activity, from its count of chats", () => {
    const { page, sdk } = mountOrg();
    page.update(READ, NOW);
    pressNode(page.el, division(UI));
    expect(heading(page).textContent).toBe("UI");
    expect(panel(page).querySelector(".org-meta")?.textContent).toBe("Division · led by UI manager");
    expect(panel(page).querySelector(".org-status")?.textContent).toBe("1 task under way · 2 at work · 3 chats · active 2 min ago");
    expect(panel(page).querySelector(".org-sess .org-lh")?.textContent).toBe("People and chats3");
    const list = panel(page).querySelector(".org-rows");
    expect(rowNames(list)).toEqual(["UI manager", "Designer", "<b>Coder</b>"]);
    titleLink(page)?.click();
    rowLinks(list)[2].click();
    expect(sdk.openChat.mock.calls).toEqual([[UI_LEAD], [CODER]]);
    expect(openButtons(page.el)).toEqual([]);
  });

  it("finds the arc itself in the search, whose detail lists the chats in no division and the leads under it", () => {
    const { page } = mountOrg();
    page.update(READ, NOW);
    typeIn(page, "northwind");
    rowLinks(page.el.querySelector(".org-results"))[0].click();
    expect(heading(page).textContent).toBe("Northwind launch");
    expect(panel(page).querySelector(".org-meta")?.textContent).toBe("Arc · 3 divisions");
    expect(rowNames(panel(page).querySelector(".org-rows"))).toEqual(["Planner", "Arc lead", "Brand manager"]);
  });

  it("says when a node was last active as a person reads a span: minutes, then hours within a day, yesterday, then the day", () => {
    const { page } = mountOrg();
    const at = (minAgo: number) => readWith(BRAND_LEAD, { lastActiveAt: new Date(NOW - minAgo * MIN).toISOString() });
    const said = (minAgo: number) => {
      page.update(at(minAgo), NOW);
      return nodeText(page.el, division(BRAND)).status;
    };
    expect(said(0)).toBe("1 chat · active just now");
    expect(said(59)).toBe("1 chat · active 59 min ago");
    expect(said(9 * 60 + 5)).toBe("1 chat · active 9h ago");
    expect(said(23 * 60 + 59)).toBe("1 chat · active 23h ago");
    expect(said(30 * 60)).toBe("1 chat · active yesterday");
    // Three days before 23 Nov.
    expect(said(72 * 60)).toBe("1 chat · active Fri 20 Nov");
  });

  it("lists every chat of a crowded division in its detail, and draws the division as one node", () => {
    const { page } = mountOrg();
    page.update(crowdedRead(3), NOW);
    expect(nodeIds(page.el)).toEqual([ROOT, division(CROWD)]);
    pressNode(page.el, division(CROWD));
    const names = rowNames(panel(page).querySelector(".org-rows"));
    expect(names).toHaveLength(30);
    expect(names.slice(0, 4)).toEqual(["Crowd lead", "Helper 27", "Helper 28", "Helper 29"]);
    expect(nodeText(page.el, division(CROWD)).status).toBe("3 at work · 30 chats · active 1 min ago");
  });

  it("keeps a division's name as plain text when its lead is not in the arc, with focus on the heading", () => {
    const { page } = mountOrg();
    page.update({ ...READ, tree: { ...TREE, divisions: TREE.divisions.map((d) => (d.id === BRAND ? { ...d, leadKey: "agent:main:gone" } : d)) } }, NOW);
    expect(nodeText(page.el, division(BRAND)).lead).toBe("No lead yet");
    pressNode(page.el, division(BRAND));
    expect(titleLink(page)).toBeNull();
    expect(document.activeElement).toBe(heading(page));
  });

  it("closes the detail on Escape and on its close button, and gives focus back to the name that opened it", () => {
    const { page } = mountOrg();
    page.update(READ, NOW);
    const name = nodeOf(page.el, division(UI))?.querySelector(".og-fig-press") as HTMLButtonElement;
    name.focus();
    name.click();
    expect(panel(page).hidden).toBe(false);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(panel(page).hidden).toBe(true);
    expect(document.activeElement).toBe(name);
    name.click();
    (panel(page).querySelector(".org-x") as HTMLButtonElement).click();
    expect(panel(page).hidden).toBe(true);
  });

  it("keeps the open detail and the nodes up to date with each read, the same nodes, and says so when a division has left the arc", () => {
    const { page } = mountOrg();
    page.update(READ, NOW);
    const node = nodeOf(page.el, division(UI));
    pressNode(page.el, division(UI));
    page.update(readWith(UI_LEAD, { label: "UI lead" }), NOW + MIN);
    expect(nodeOf(page.el, division(UI))).toBe(node);
    expect(nodeText(page.el, division(UI)).lead).toBe("UI lead");
    expect(rowNames(panel(page).querySelector(".org-rows"))[0]).toBe("UI lead");
    page.update({ ...READ, tree: { ...TREE, divisions: TREE.divisions.filter((d) => d.id !== UI) } }, NOW + 2 * MIN);
    expect(panel(page).textContent).toContain("This is no longer in the arc.");
    expect(heading(page).textContent).toBe("UI");
  });

  it("finds agents, divisions and words from a chat, lists them, and lights the node each sits in", () => {
    const { page } = mountOrg();
    page.update(READ, NOW);
    typeIn(page, "build host");
    const results = page.el.querySelector(".org-results") as HTMLElement;
    expect(results.hidden).toBe(false);
    expect(rowNames(results)).toEqual(["<b>Coder</b>"]);
    // The coder is no node of its own: its division's is lit.
    expect(lit(page)).toBe(`[data-org-node="${division(UI)}"] { box-shadow: 0 0 0 2px hsl(var(--status-running)); }`);
    rowLinks(results)[0].click();
    expect(heading(page).textContent).toBe("<b>Coder</b>");
    // The coder has no status line of its own: none is shown.
    expect((panel(page).querySelector(".org-status") as HTMLElement).hidden).toBe(true);
    typeIn(page, "brand");
    expect(rowNames(results)).toEqual(["Brand", "Brand manager"]);
    typeIn(page, "nothing at all");
    expect(results.textContent).toContain("Nothing matches");
    expect(lit(page)).toBe("");
  });

  it("writes agents' words as text, never as markup, and keeps a key in its own selector", () => {
    const { page } = mountOrg();
    const odd = 'agent:main:a"b\\c';
    const read = {
      ...READ,
      tree: {
        ...TREE,
        divisions: [...TREE.divisions, { id: "odd-1", name: MARKUP, leadKey: odd, managerKeys: [odd], counts: {} }],
        sessions: [...TREE.sessions, session(odd, ROOT, { title: MARKUP, statusLine: MARKUP, divisionId: "odd-1", role: "manager" })],
      },
    };
    page.update(read, NOW);
    expect(page.el.querySelector("img[src='x']")).toBeNull();
    expect(nodeText(page.el, "division:odd-1")).toMatchObject({ name: MARKUP, lead: MARKUP });
    typeIn(page, "img src");
    expect(lit(page)).toContain('[data-org-node="division:odd-1"]');
    pressNode(page.el, "division:odd-1");
    expect(panel(page).querySelector("img[src='x']")).toBeNull();
    const { selectorOf } = (window as unknown as { ArcLiveOrgTree: { selectorOf: (id: string) => string } }).ArcLiveOrgTree;
    expect(selectorOf(odd)).toBe('[data-org-node="agent:main:a\\22 b\\5c c"]');
    expect(document.querySelector(selectorOf(odd))).toBeNull();
  });

  it("says calmly what it is waiting for, and an arc with no chats", () => {
    const { page } = mountOrg();
    expect(page.el.querySelector(".org-calm")?.textContent).toBe("Reading the arc…");
    page.update({ ...READ, tree: { rootKey: ROOT, truncated: false, divisions: [], sessions: [] } }, NOW);
    expect(page.el.querySelector(".org-calm")?.textContent).toBe("No chats in this arc yet.");
    expect((page.el.querySelector(".og") as HTMLElement).hidden).toBe(true);
  });

  // Frank, 28 Nov 2026, 09:00: "better use of icons, more interesting card, information presented interestingly".
  it("draws each number as a figure with its icon, none for a count of none, and says the same in one sentence for a screen reader", () => {
    const { page } = mountOrg();
    page.update(READ, NOW);
    expect(figuresOf(page.el, division(UI))).toEqual(["2 at work", "1 tasks", "3 chats"]);
    expect(figuresOf(page.el, division(ARC))).toEqual(["1 at work", "1 chats"]);
    expect(figuresOf(page.el, division(BRAND))).toEqual(["1 chats"]);
    expect(figuresOf(page.el, ROOT)).toEqual(["3 divisions", "1 tasks", "4 at work"]);
    const ui = nodeOf(page.el, division(UI)) as HTMLElement;
    expect(ui.querySelectorAll(".og-fig:not([hidden]) svg")).toHaveLength(3);
    // Each figure says what it counts to the eye that hovers it; only the count of chats is a control.
    expect([...ui.querySelectorAll<HTMLElement>(".og-fig:not([hidden])")].map((f) => f.title)).toEqual(["2 at work", "1 task under way", "3 chats: show its people and chats"]);
    expect([...ui.querySelectorAll(".og-fig:not([hidden])")].map((f) => f.tagName)).toEqual(["SPAN", "SPAN", "BUTTON"]);
    expect(ui.querySelector(".og-st")?.classList.contains("sr")).toBe(true);
    // The figures of a card that is at work are lit, and its card says so.
    expect(ui.hasAttribute("data-live")).toBe(true);
    expect(ui.querySelector(".og-live .og-fl")?.textContent).toBe("at work");
    expect(nodeOf(page.el, division(BRAND))?.hasAttribute("data-live")).toBe(false);
    expect(nodeOf(page.el, division(BRAND))?.querySelector(".og-live")).toBeNull();
  });

  // Frank, 28 Nov 2026, 09:00 (via the lead): one rule for filed tasks on every card.
  it("says a division's filed tasks on its card, as a figure and in its status, when it has any, whether or not it has a lead", async () => {
    const map = { ...MAP_ANSWER, divisions: { [COMPANY]: 2, [ARC]: 83 } };
    const { page } = mountOrg(fakeSdk({ "arc.records.list": map }));
    page.update(READ, NOW);
    await settle();
    const filed = (id: string) => nodeOf(page.el, id)?.querySelector<HTMLElement>(".og-filed:not([hidden])")?.textContent ?? null;
    expect(filed(division(ARC))).toBe("83 filed");
    expect(nodeText(page.el, division(ARC)).status).toBe("1 at work · 1 chat · 83 filed tasks · active 4 min ago");
    expect(filed(division(COMPANY))).toBe("2 filed");
    expect(nodeText(page.el, division(COMPANY)).status).toBe("2 filed tasks");
    // The record is said in the foot, apart from the work under way (the figures).
    expect(figuresOf(page.el, division(ARC))).toEqual(["1 at work", "1 chats"]);
    expect(figuresOf(page.el, division(COMPANY))).toEqual([]);
    // A division with none says none: no zero, nothing drawn.
    expect(filed(division(UI))).toBeNull();
    expect(nodeText(page.el, division(UI)).status).not.toContain("filed");
  });

  it("gives each division an icon from the words of its name, the group mark for any other, and a colour that is the same on every read", () => {
    mountOrg();
    const { markOf } = (window as unknown as { ArcLiveOrgTree: { markOf: (id: string, name: string) => { icon: string; hue: number } } }).ArcLiveOrgTree;
    expect(markOf("ops-abcdef012345", "Ops").icon).toBe("wrench");
    expect(markOf("org-abcdef012345", "Company").icon).toBe("building-2");
    expect(markOf("x-123", "Runtime team").icon).toBe("cpu");
    expect(markOf("zzz-0123", "Zzz").icon).toBe("division");
    expect(markOf("ops-abcdef012345", "Ops").hue).toBe(markOf("another-id", "Ops").hue);
    expect(markOf("a", "Ops").hue).not.toBe(markOf("a", "Platform").hue);
    // Every icon a division can wear is in the app's own set.
    const dom = readFileSync(path.join(process.cwd(), "../runtime/assets/apps/arc-live/dom.js"), "utf8");
    const tree = readFileSync(path.join(process.cwd(), "../runtime/assets/apps/arc-live/org-tree.js"), "utf8");
    const names = [...(/var MARKS = \{([\s\S]*?)\};/.exec(tree)?.[1] ?? "").matchAll(/: "([a-z0-9-]+)"/g)].map((m) => m[1]);
    expect(names.length).toBeGreaterThan(20);
    for (const name of new Set(names)) expect(dom, name).toContain(`"${name}":`);
  });

  // Frank, 28 Nov 2026, 09:00: "all division cards the same height", and "every card in a group has same height".
  it("sets every card of a row as tall as the tallest of its row, and none where there is no row", async () => {
    const resize = fakeResizeObserver();
    const { page } = mountOrg(fakeSdk({ "arc.records.list": MAP_ANSWER }));
    const heights: Record<string, number> = { [ROOT]: 120, [division(ARC)]: 150, [division(UI)]: 190, [division(BRAND)]: 170, [division(COMPANY)]: 130 };
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const id = this.hasAttribute("data-org-node") ? this.getAttribute("data-org-node") : null;
      const height = id ? (heights[id] ?? 0) : 0;
      return { x: 0, y: 0, left: 0, top: 0, width: 200, height, right: 200, bottom: height, toJSON: () => ({}) } as DOMRect;
    });
    const diagram = page.el.querySelector(".og") as HTMLElement;
    page.update(READ, NOW);
    await settle();
    resize(diagram, 640, 360);
    const row = (id: string) => (nodeOf(page.el, id)?.parentElement?.parentElement as HTMLElement).style.getPropertyValue("--og-h");
    // Arc, Brand and Company side by side under the arc: the tallest is Brand's 170, and UI (190) sits alone under Arc.
    expect(row(division(ARC))).toBe("170px");
    expect(row(division(BRAND))).toBe("170px");
    expect(row(division(COMPANY))).toBe("170px");
    expect(row(division(UI))).toBe("190px");
    // The arc's own card is a group of its own.
    expect((nodeOf(page.el, ROOT)?.parentElement?.parentElement as HTMLElement).style.getPropertyValue("--og-h")).toBe("");
    const css = readFileSync(path.join(process.cwd(), "../runtime/assets/apps/arc-live/pages.css"), "utf8");
    expect(css).toContain(".og-kids > .og-item > .og-node { min-height: var(--og-h, 0px); }");
    // The rows of the detail are all one height as well.
    expect(/\.org-row \{[^}]*\bheight: 52px/.test(css)).toBe(true);
  });

  // The review of 28 Nov 2026: "Orchestration" broke as "Orchestratio / n" at 1440.
  it("wraps a division's name only between words: a word longer than the room is cut short with an ellipsis and keeps its whole name in its title", () => {
    const css = readFileSync(path.join(process.cwd(), "../runtime/assets/apps/arc-live/pages.css"), "utf8");
    const rule = (selector: string) => new RegExp(`(^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([^}]*)\\}`).exec(css)?.[2] ?? "";
    const name = rule(".og-name");
    expect(name).not.toMatch(/overflow-wrap:\s*anywhere|word-break:\s*break-all|break-word/);
    expect(name).toMatch(/overflow-wrap:\s*normal/);
    expect(name).toMatch(/text-overflow:\s*ellipsis/);
    expect(name).toMatch(/overflow:\s*hidden/);
    // The column the name sits in may be narrower than the longest word, else the word would push the card wider.
    expect(rule(".og-head")).toContain("grid-template-columns: minmax(0, 1fr)");
    const { page } = mountOrg();
    page.update(READ, NOW);
    expect((nodeOf(page.el, division(UI))?.querySelector(".og-name") as HTMLElement).title).toBe("UI");
    expect((nodeOf(page.el, ROOT)?.querySelector(".og-name") as HTMLElement).title).toBe("Northwind launch");
  });

  // Ops on mai, 28 Nov 2026: a test chat whose title is a long sentence wrapped to ~8 lines on its card.
  it("clamps a long card title to two lines with an ellipsis and keeps the full title reachable in tooltips", async () => {
    const css = readFileSync(path.join(process.cwd(), "../runtime/assets/apps/arc-live/pages.css"), "utf8");
    const name = /(^|\n)\.og-name \{([^}]*)\}/.exec(css)?.[2] ?? "";
    expect(name).toMatch(/display:\s*-webkit-box/);
    expect(name).toMatch(/-webkit-box-orient:\s*vertical/);
    expect(name).toMatch(/-webkit-line-clamp:\s*2/);
    expect(name).toMatch(/overflow:\s*hidden/);
    expect(name).toMatch(/text-overflow:\s*ellipsis/);
    expect(name).toMatch(/overflow-wrap:\s*normal/);

    const longArc = "Verify end-to-end harness steering and recovery across every staging worker without dropping context";
    const longDiv = "Automated integration verification for multi-division orchestration handoffs and retry timing";
    const longLeadless = "Unassigned compliance audit checklist for long-running background automation jobs";
    const map = {
      ...MAP_ANSWER,
      repos: [{ name: longLeadless, repo: "example-org/company-records", divisions: [COMPANY] }],
    };
    const { page } = mountOrg(fakeSdk({ "arc.records.list": map }));
    page.update(
      {
        ...READ,
        tree: {
          ...TREE,
          divisions: TREE.divisions.map((d) => (d.id === UI ? { ...d, name: longDiv } : d)),
          sessions: TREE.sessions.map((s) => (s.key === ROOT ? { ...s, title: longArc } : s)),
        },
      },
      NOW,
    );
    await settle();

    const arcNode = nodeOf(page.el, ROOT) as HTMLElement;
    expect((arcNode.querySelector(".og-name") as HTMLElement).textContent).toBe(longArc);
    expect((arcNode.querySelector(".og-name") as HTMLElement).title).toBe(longArc);
    expect((arcNode.querySelector(".og-who-arc") as HTMLElement).title).toBe(`Open agent: ${longArc}`);

    const divNode = nodeOf(page.el, division(UI)) as HTMLElement;
    expect((divNode.querySelector(".og-name") as HTMLElement).textContent).toBe(longDiv);
    expect((divNode.querySelector(".og-name") as HTMLElement).title).toBe(longDiv);
    expect((divNode.querySelector(".og-hit") as HTMLElement).title).toBe(`${longDiv}: open UI manager's chat`);

    const leadlessNode = nodeOf(page.el, division(COMPANY)) as HTMLElement;
    expect((leadlessNode.querySelector(".og-name") as HTMLElement).textContent).toBe(longLeadless);
    expect((leadlessNode.querySelector(".og-name") as HTMLElement).title).toBe(longLeadless);
    expect((leadlessNode.querySelector(".og-hit") as HTMLElement).title).toBe(`${longLeadless}: show its people and chats`);
  });

  it("adds no border, margin, padding, background or width cap of its own: the diagram fills the page's layout, its nodes in the container colour", () => {
    const css = readFileSync(path.join(process.cwd(), "../runtime/assets/apps/arc-live/pages.css"), "utf8");
    const rule = (selector: string) => {
      const found = new RegExp(`(^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([^}]*)\\}`).exec(css);
      if (!found) throw new Error(`no ${selector} rule`);
      return found[2];
    };
    for (const selector of [".og", ".og-arcs", ".og-arcs > .og-item"]) expect(rule(selector)).not.toMatch(/\b(border|margin|padding|background|box-shadow)\s*:/);
    // The whole layout width the page gives it, as the old map's container had (Mai, 28 Nov 2026): no cap of its own.
    for (const selector of [".og", ".og-arcs", ".og-arcs > .og-item"]) expect(rule(selector)).not.toMatch(/\bmax-width\s*:/);
    expect(rule(".og-node")).toContain("background-color: hsl(var(--card))");
    expect(rule(".og-node")).toContain("box-shadow: var(--shadow-surface)");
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
      if (method === "arc.records.list") return { ok: true, payload: MAP_ANSWER };
      return { ok: false, error: { code: "UNKNOWN", message: "unknown" } };
    });
    return { request, openChat: vi.fn(), open: vi.fn(), setView: vi.fn(), status: "connected", on: () => () => {}, onStatus: () => () => {} };
  }

  function start(search: string, gw = fakeGateway()) {
    window.history.replaceState(null, "", `/${search}`);
    document.body.innerHTML = new DOMParser().parseFromString(arcLiveFile("index.html"), "text/html").body.innerHTML;
    (window as unknown as { PlayerOne: unknown }).PlayerOne = { connect: () => Promise.resolve(gw) };
    runArcLiveScripts();
    return gw;
  }

  it("stands in the Organization tab as the default page, reads the arc's map, and opens a lead's chat by name", async () => {
    const gw = start(`?chat=${encodeURIComponent(ROOT)}&tab=activity`);
    await settle();
    const page = document.getElementById("panel-organization") as HTMLElement;
    expect(page.classList.contains("org")).toBe(true);
    expect(page.getAttribute("role")).toBe("tabpanel");
    expect(page.hidden).toBe(true);
    expect(nodeIds(page)).toEqual([ROOT, division(ARC), division(UI), division(BRAND)]);
    // Hidden behind Activity: the map is not read until its tab is shown.
    expect(gw.request.mock.calls.some((call) => call[0] === "arc.records.list" && (call[1] as { kind?: string }).kind === "task")).toBe(false);
    (document.getElementById("tab-organization") as HTMLButtonElement).click();
    await settle();
    expect(page.hidden).toBe(false);
    expect(nodeOf(page, division(COMPANY))).not.toBeNull();
    pressNode(page, division(ARC));
    titleLink({ el: page } as Page)?.click();
    expect(gw.openChat.mock.calls).toEqual([[ARC_LEAD]]);
    expect(openButtons(document)).toEqual([]);
  });

  it("opens at the Organization tab its address names and draws the arc there as soon as it is read", async () => {
    start(`?chat=${encodeURIComponent(ROOT)}&tab=organization`);
    await settle();
    expect((document.getElementById("panel-organization") as HTMLElement).hidden).toBe(false);
    expect((document.getElementById("panel-activity") as HTMLElement).hidden).toBe(true);
    expect(nodeIds(document.getElementById("panel-organization") as HTMLElement)).toContain(division(COMPANY));
  });
});
