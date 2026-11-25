import { vi } from "vitest";
import { runArcLiveScripts } from "./arc-live.test-helpers";

/**
 * The Organization tab's tests' sample arcs and fakes (`arc-live-org.test.ts`): an arc with three divisions, one whose
 * names are machine-made, a crowded one that folds, Arc's org chart for apps faked, a stage's ResizeObserver driven by
 * hand, and the page mounted on its own over a fake SDK.
 */

export type OrgNode = {
  id: string;
  kind?: "division" | "more";
  count?: number;
  label: string;
  sublabel?: string;
  detail?: string;
  warning?: boolean;
  face?: string;
  children?: OrgNode[];
};
export type ChartOptions = { nodes: OrgNode[]; title?: string; focusId?: string | null; onOpenNode?: (node: OrgNode) => void; zoom?: boolean; fit?: boolean };
export type Page = { el: HTMLElement; update: (read: unknown, now: number) => void; shown: () => void };

export const NOW = Date.parse("2026-11-23T12:00:00Z");
export const MIN = 60_000;
export const ROOT = "agent:main:main";
export const PLANNER = "agent:main:planner";
export const ARC_LEAD = "agent:main:arc";
export const UI_LEAD = "agent:main:ui";
export const CODER = "agent:main:coder";
export const DESIGNER = "agent:main:designer";
export const BRAND_LEAD = "agent:main:brand";
export const ARC = "arc-2b7c91d4";
export const UI = "ui-0f868447";
export const BRAND = "brand-4c2f9a1b";
export const MARKUP = "<img src=x onerror=alert(1)>";
export const CODER_NOTE = "Waiting on the build host. It is out of disk.";
export const DESIGNER_NOTE = "Mockup B is open. The map draws every division and its chats.";
export const iso = (minAgo: number) => new Date(NOW - minAgo * MIN).toISOString();

export const session = (key: string, parentKey: string | null, extra: Record<string, unknown>) => ({
  key,
  parentKey,
  depth: 1,
  agentId: "main",
  label: null,
  title: null,
  state: "idle",
  halted: false,
  role: null,
  divisionId: null,
  divisionName: null,
  leads: [],
  statusLine: null,
  lastActiveAt: iso(5),
  latestEntry: null,
  ...extra,
});

export const TREE = {
  rootKey: ROOT,
  truncated: false,
  divisions: [
    { id: ARC, name: "Arc", leadKey: ARC_LEAD, managerKeys: [ARC_LEAD], counts: { sessions: 1, managers: 1, workers: 0, running: 1 } },
    { id: UI, name: "UI", leadKey: UI_LEAD, managerKeys: [UI_LEAD], counts: { sessions: 3, managers: 1, workers: 2, running: 2 } },
    { id: BRAND, name: "Brand", leadKey: BRAND_LEAD, managerKeys: [BRAND_LEAD], counts: { sessions: 1, managers: 1, workers: 0, running: 0 } },
  ],
  sessions: [
    session(ROOT, null, { depth: 0, title: "Northwind launch", role: "manager", state: "running", statusLine: "Showing the operator the launch plan", lastActiveAt: iso(1) }),
    session(PLANNER, ROOT, { label: "Planner", role: "worker", lastActiveAt: iso(20) }),
    session(ARC_LEAD, ROOT, { label: "Arc lead", role: "manager", divisionId: ARC, divisionName: "Arc", state: "running", lastActiveAt: iso(4) }),
    // A worker the tree meets before its manager: the division still lists its manager first.
    session(CODER, UI_LEAD, {
      depth: 3,
      label: "<b>Coder</b>",
      role: "worker",
      divisionId: UI,
      divisionName: "UI",
      state: "running",
      lastActiveAt: iso(6),
      latestEntry: { id: 7, at: NOW - 3 * MIN, kind: "event", status: "blocked", taskId: "t7", note: CODER_NOTE },
    }),
    session(UI_LEAD, ARC_LEAD, { depth: 2, label: "UI manager", role: "manager", divisionId: UI, divisionName: "UI", lastActiveAt: iso(9) }),
    session(DESIGNER, UI_LEAD, {
      depth: 3,
      label: "Designer",
      role: "worker",
      divisionId: UI,
      divisionName: "UI",
      state: "running",
      statusLine: MARKUP,
      lastActiveAt: iso(2),
      latestEntry: { id: 9, at: NOW - 2 * MIN, kind: "status", status: "completed", taskId: "mock-b", note: DESIGNER_NOTE },
    }),
    session(BRAND_LEAD, ROOT, { label: "Brand manager", role: "manager", divisionId: BRAND, divisionName: "Brand", halted: true, lastActiveAt: iso(90) }),
  ],
};

/**
 * The journal of the last hour: the designer's entry carries a headline, the coder's does not. The runtime's own row
 * says the designer started work again after it finished its mockup, so it is at work (`ArcLiveModel.isAtWork`).
 */
export const ENTRIES = [
  { id: 10, at: NOW - MIN, who: "Designer", sessionKey: DESIGNER, rootKey: ROOT, arc: ROOT, kind: "status", scale: "task", urgency: "routine", status: "active", taskId: null, note: "Run started", divisions: [UI], runtime: true, currentStatus: null },
  { id: 9, at: NOW - 2 * MIN, who: "Designer", sessionKey: DESIGNER, rootKey: ROOT, arc: ROOT, kind: "status", scale: "task", urgency: "routine", status: "completed", taskId: "mock-b", note: DESIGNER_NOTE, headline: "Mockup B open", divisions: [UI], runtime: false, currentStatus: null },
  { id: 7, at: NOW - 3 * MIN, who: "<b>Coder</b>", sessionKey: CODER, rootKey: ROOT, arc: ROOT, kind: "event", scale: "task", urgency: "routine", status: "blocked", taskId: "t7", note: CODER_NOTE, divisions: [UI], runtime: false, currentStatus: null },
];

export const READ = { tree: TREE, waiting: { items: [], truncated: false }, needs: { items: [], truncated: false }, entries: ENTRIES };

/** A read of the same arc with one session changed. */
export const readWith = (key: string, change: Record<string, unknown>) => ({
  ...READ,
  tree: { ...TREE, sessions: TREE.sessions.map((s) => (s.key === key ? { ...s, ...change } : s)) },
});

/**
 * An arc whose names are all machine-made but the arc's own: a lead known by its division's id and role, a team chat
 * whose label carries a generated id, and agents whose ids are a path, a slash and nothing at all.
 */
export const OPS = "arc-000000000000";
export const OPS_ROOT = "agent:main:launch";
export const OPS_LEAD = "agent:ops:lead";
export const OPS_TEAM = "agent:ops:team";
export const DOTS = "agent:main:dots";
export const SLASH = "agent:main:slash";
export const WRITER = "agent:writer:draft";
export const IDS = ["2b7e1a1a8558", "89d554ad", "agent:"];
export const OPS_READ = {
  ...READ,
  entries: [],
  tree: {
    rootKey: OPS_ROOT,
    truncated: false,
    divisions: [{ id: OPS, name: "Ops", leadKey: OPS_LEAD, managerKeys: [OPS_LEAD], counts: {} }],
    sessions: [
      session(OPS_ROOT, null, { depth: 0, title: "Northwind launch", role: "manager" }),
      session(OPS_LEAD, OPS_ROOT, { agentId: "ops", label: `${OPS}:lead`, role: "manager", divisionId: OPS, divisionName: "Ops" }),
      session(OPS_TEAM, OPS_LEAD, { depth: 2, agentId: "ops", label: "team-chat-ops-manager-89d554ad", role: "worker", divisionId: OPS, divisionName: "Ops" }),
      session(DOTS, OPS_ROOT, { agentId: "..", label: "Parent path" }),
      session(SLASH, OPS_ROOT, { agentId: "a/b", label: "Slashed" }),
      session(WRITER, OPS_ROOT, { agentId: null, label: "Writer" }),
    ],
  },
};

/**
 * A crowded arc: the Crowd division with 30 chats, its lead (quiet for 15 hours) and 29 helpers, helper n last heard
 * from n × 10 minutes ago. The three oldest helpers are running, and helper 20 spoke long ago but wrote a minute ago.
 * `loose` adds that many chats in no division, under the arc's own chat, loose n last heard from n minutes ago.
 */
export const CROWD = "crowd-5d0c7e2a";
export const CROWD_LEAD = "agent:main:crowd-lead";
export const RUNNING_HELPERS = [27, 28, 29];
export const helper = (n: number) => `agent:main:helper-${n}`;
export const loose = (n: number) => `agent:main:loose-${n}`;
export const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
export function crowdedRead(looseCount = 0) {
  const helpers = range(1, 29).map((n) =>
    session(helper(n), CROWD_LEAD, {
      depth: 2,
      label: `Helper ${n}`,
      role: "worker",
      divisionId: CROWD,
      divisionName: "Crowd",
      state: RUNNING_HELPERS.includes(n) ? "running" : "idle",
      lastActiveAt: iso(n * 10),
      latestEntry: n === 20 ? { id: 2000, at: NOW - MIN, kind: "status", status: "active", taskId: "notes", note: "Writing the launch notes." } : null,
    }),
  );
  return {
    ...READ,
    entries: [],
    tree: {
      rootKey: ROOT,
      truncated: false,
      divisions: [{ id: CROWD, name: "Crowd", leadKey: CROWD_LEAD, managerKeys: [CROWD_LEAD], counts: {} }],
      sessions: [
        session(ROOT, null, { depth: 0, title: "Northwind launch", role: "manager", lastActiveAt: iso(1) }),
        ...range(1, looseCount).map((n) => session(loose(n), ROOT, { label: `Loose ${n}`, role: "worker", lastActiveAt: iso(n) })),
        session(CROWD_LEAD, ROOT, { label: "Crowd lead", role: "manager", divisionId: CROWD, divisionName: "Crowd", lastActiveAt: iso(900) }),
        ...helpers,
      ],
    },
  };
}

/** Arc's org chart for apps, faked: what it was given, its fits and focuses, and each node drawn as a button. */
/**
 * `holds`: the chart as main's was before Ada 995f2f59's, which keeps every update while the pointer is on it and knows
 * no { now: true }: an update is recorded but not drawn.
 */
export function fakeChart({ holds = false }: { holds?: boolean } = {}) {
  const made: Array<{ el: HTMLElement; options: ChartOptions }> = [];
  const updates: OrgNode[][] = [];
  const focused: string[] = [];
  // Whether the chart held each node it was asked to bring into view, as the real one answers.
  const held: boolean[] = [];
  let fits = 0;
  let destroyed = 0;
  const draw = (el: HTMLElement, nodes: OrgNode[]) => {
    el.textContent = "";
    const walk = (list: OrgNode[]) =>
      list.forEach((node) => {
        const button = document.createElement("button");
        button.setAttribute("data-org-chart-node", node.id);
        button.textContent = node.label;
        el.appendChild(button);
        walk(node.children ?? []);
      });
    walk(nodes);
  };
  const orgChart = vi.fn((el: HTMLElement, options: ChartOptions) => {
    made.push({ el, options });
    draw(el, options.nodes);
    return {
      update: (nodes: OrgNode[]) => {
        updates.push(nodes);
        if (!holds) draw(el, nodes);
      },
      focus: (id: string) => {
        focused.push(id);
        held.push(find(id) !== undefined);
        return held[held.length - 1];
      },
      fit: () => {
        fits += 1;
        return true;
      },
      destroy: () => {
        destroyed += 1;
      },
    };
  });
  (window as unknown as { PlayerOneUI: unknown }).PlayerOneUI = { orgChart };
  const shown = () => updates.at(-1) ?? made.at(-1)?.options.nodes ?? [];
  const find = (id: string, list: OrgNode[] = shown()): OrgNode | undefined => {
    for (const node of list) {
      if (node.id === id) return node;
      const below = find(id, node.children ?? []);
      if (below) return below;
    }
    return undefined;
  };
  /** A press on a node, as the chart reports one: the app's own node, through `onOpenNode`. */
  const press = (id: string) => made.at(-1)?.options.onOpenNode?.(find(id) as OrgNode);
  /** The ids of a node's children as drawn now. */
  const childIds = (id: string) => (find(id)?.children ?? []).map((node) => node.id);
  return { orgChart, made, updates, focused, held, shown, find, childIds, press, fits: () => fits, destroyed: () => destroyed };
}

/** A stage that changes size: the ResizeObserver the page watches its stage with, driven by hand. */
export function fakeResizeObserver() {
  const watched: Array<{ fn: (entries: unknown[]) => void; el: Element }> = [];
  class Observer {
    fn: (entries: unknown[]) => void;
    constructor(fn: (entries: unknown[]) => void) {
      this.fn = fn;
    }
    observe(el: Element) {
      watched.push({ fn: this.fn, el });
    }
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", Observer);
  return (el: Element, width: number, height: number) => watched.filter((w) => w.el === el).forEach((w) => w.fn([{ target: el, contentRect: { width, height } }]));
}

export function fakeSdk() {
  return { openChat: vi.fn(), open: vi.fn(), request: vi.fn() };
}

/** The page on its own, mounted with the context every page of the arc gets (`app.js`), over a fake SDK. */
export function mountOrg(sdk = fakeSdk()) {
  runArcLiveScripts(["dom.js", "model.js", "org-tree.js", "org.js"]);
  const ctx = {
    gw: () => sdk,
    chat: () => ROOT,
    openChat: (key: string) => sdk.openChat(key),
    open: (kind: string, ref: string) => sdk.open(kind, ref),
  };
  const page = (window as unknown as { ArcLiveOrg: { mount: (ctx: unknown) => Page } }).ArcLiveOrg.mount(ctx);
  document.body.appendChild(page.el);
  return { page, sdk };
}

/** The tree's shape: each node's id, and its children's. */
export const shape = (nodes: OrgNode[]): unknown[] => nodes.map((node) => (node.children ? { id: node.id, children: shape(node.children) } : { id: node.id }));
export const all = (nodes: OrgNode[]): OrgNode[] => nodes.flatMap((node) => [node, ...all(node.children ?? [])]);
export const ids = (nodes: OrgNode[]): string[] => all(nodes).map((node) => node.id);

export const panel = (page: Page) => page.el.querySelector(".org-panel") as HTMLElement;
export const heading = (page: Page) => panel(page).querySelector("h2") as HTMLElement;
/** The name at the top of the detail, while it is the way into a chat. */
export const titleLink = (page: Page) => panel(page).querySelector("h2 > button.title-link:not([hidden])") as HTMLButtonElement | null;
export const rowNames = (list: Element | null) => [...(list?.querySelectorAll(".org-row .n") ?? [])].map((name) => name.textContent);
export const rowLinks = (list: Element | null) => [...(list?.querySelectorAll<HTMLButtonElement>(".org-row button.title-link") ?? [])];
export const lit = (page: Page) => page.el.querySelector("style")?.textContent ?? "";
export const button = (root: ParentNode, words: string) => [...root.querySelectorAll("button")].find((b) => b.textContent === words) as HTMLButtonElement;
/** What the page shows as text: everything but the lit boxes' rule, which is a stylesheet. */
export const shownText = (root: Element) => {
  const copy = root.cloneNode(true) as Element;
  copy.querySelectorAll("style").forEach((style) => style.remove());
  return copy.textContent ?? "";
};
/** The words of every button on the page that opens something by name, as an "Open" button would. */
export const openButtons = (root: ParentNode) => [...root.querySelectorAll("button")].map((b) => b.textContent ?? "").filter((words) => /^\s*open\b/i.test(words));

export function typeIn(page: Page, words: string) {
  const input = page.el.querySelector(".org-search") as HTMLInputElement;
  input.value = words;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  return input;
}
