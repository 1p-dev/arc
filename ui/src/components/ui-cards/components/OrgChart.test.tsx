/**
 * OrgChart (T-1204 / D-1204): top-down hierarchy with CSS elbow connectors,
 * responsive desktop scroll vs narrow-pane indented elbow outline, accessible
 * `.uc-sr` ARIA tree, empty-section collapse, and stylesheet partial invariants.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import OrgChart, { type OrgChartProps } from "./OrgChart";
import { host } from "./test-host";

type Observed = { callback: ResizeObserverCallback; targets: Set<Element>; observer: ResizeObserver };
const observers = new Set<Observed>();

class ResizeObserverFake {
  private readonly entry: Observed;
  constructor(callback: ResizeObserverCallback) {
    this.entry = { callback, targets: new Set(), observer: this as unknown as ResizeObserver };
    observers.add(this.entry);
  }
  observe(target: Element) {
    this.entry.targets.add(target);
  }
  unobserve(target: Element) {
    this.entry.targets.delete(target);
  }
  disconnect() {
    this.entry.targets.clear();
    observers.delete(this.entry);
  }
}

function reportResize() {
  act(() => {
    for (const { callback, targets, observer } of [...observers]) {
      if (targets.size) callback([...targets].map((target) => ({ target }) as ResizeObserverEntry), observer);
    }
  });
}

let room = 680;
let naturalWidth = 520;
let scrollLeft = 0;

const original = {
  observer: globalThis.ResizeObserver,
  clientWidth: Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth"),
  scrollWidth: Object.getOwnPropertyDescriptor(Element.prototype, "scrollWidth"),
  scrollLeft: Object.getOwnPropertyDescriptor(Element.prototype, "scrollLeft"),
};

beforeAll(() => {
  globalThis.ResizeObserver = ResizeObserverFake as unknown as typeof ResizeObserver;
  Object.defineProperty(Element.prototype, "clientWidth", {
    configurable: true,
    get(this: Element) {
      if (this.classList.contains("uc-org") || this.classList.contains("uc-org-scroll")) return room;
      return 0;
    },
  });
  Object.defineProperty(Element.prototype, "scrollWidth", {
    configurable: true,
    get(this: Element) {
      if (this.classList.contains("uc-org-root") || this.classList.contains("uc-org-scroll")) return naturalWidth;
      return 0;
    },
  });
  Object.defineProperty(Element.prototype, "scrollLeft", {
    configurable: true,
    get(this: Element) {
      return this.classList.contains("uc-org-scroll") ? scrollLeft : 0;
    },
    set(this: Element, value: number) {
      if (this.classList.contains("uc-org-scroll")) scrollLeft = value;
    },
  });
});

afterAll(() => {
  globalThis.ResizeObserver = original.observer;
  if (original.clientWidth) Object.defineProperty(Element.prototype, "clientWidth", original.clientWidth);
  if (original.scrollWidth) Object.defineProperty(Element.prototype, "scrollWidth", original.scrollWidth);
  if (original.scrollLeft) Object.defineProperty(Element.prototype, "scrollLeft", original.scrollLeft);
});

beforeEach(() => {
  room = 680;
  naturalWidth = 520;
  scrollLeft = 0;
});

const ORG_THREE_LEVEL = {
  title: "Elena Vance",
  subtitle: "VP Engineering",
  badge: "24",
  children: [
    {
      title: "Platform",
      subtitle: "Marcus Cole",
      tone: "info",
      children: [
        { title: "Runtime", subtitle: "4 engineers", note: "Gateway & tools" },
        { title: "Storage", subtitle: "3 engineers", note: "SQLite & sync" },
      ],
    },
    {
      title: "Product UI",
      subtitle: "Priya Nair",
      tone: "success",
      children: [
        { title: "Web Chat", subtitle: "4 engineers", note: "Cards & panels" },
      ],
    },
    {
      title: "Reliability",
      subtitle: "Tomasz Nowak",
      note: "Infra, CI & on-call",
    },
  ],
};

function draw(props: Partial<OrgChartProps> & Pick<OrgChartProps, "root">, accessibility?: { label?: string; description?: string }) {
  const out = render(<OrgChart {...host()} accessibility={accessibility} {...props} />);
  const figure = out.container.querySelector("figure.uc-org") as HTMLElement | null;
  return { ...out, figure };
}

describe("OrgChart: structure, tones and optional fields", () => {
  it("renders a 3-level hierarchy with default brand accent on root, branch tones, badge, subtitle, note and caption", () => {
    const { figure } = draw({ root: ORG_THREE_LEVEL, caption: "Direct reporting lines effective January 2027." });
    expect(figure).not.toBeNull();
    expect(figure?.getAttribute("data-view")).toBe("OrgChart");
    expect(figure?.getAttribute("data-layout")).toBe("tree");

    const nodes = [...(figure?.querySelectorAll(".uc-org-node") ?? [])];
    expect(nodes).toHaveLength(7);

    // Root node defaults to brand accent and carries badge + subtitle.
    const rootNode = nodes[0];
    expect(rootNode.hasAttribute("data-root")).toBe(true);
    expect(rootNode.getAttribute("data-tone")).toBe("brand");
    expect(rootNode.querySelector(".uc-org-title")?.textContent).toBe("Elena Vance");
    expect(rootNode.querySelector(".uc-org-badge")?.textContent).toBe("24");
    expect(rootNode.querySelector(".uc-org-badge")?.getAttribute("data-tone")).toBe("brand");
    expect(rootNode.querySelector(".uc-org-sub")?.textContent).toBe("VP Engineering");
    expect(rootNode.querySelector(".uc-org-note")).toBeNull();

    // Toned intermediate branch + leaf footer note.
    const platform = nodes.find((n) => n.querySelector(".uc-org-title")?.textContent === "Platform");
    expect(platform?.getAttribute("data-tone")).toBe("info");
    expect(platform?.hasAttribute("data-root")).toBe(false);

    const runtime = nodes.find((n) => n.querySelector(".uc-org-title")?.textContent === "Runtime");
    expect(runtime?.getAttribute("data-tone")).toBeNull();
    expect(runtime?.querySelector(".uc-org-note")?.textContent).toBe("Gateway & tools");

    // Caption sits last inside the figure.
    expect(figure?.lastElementChild?.tagName).toBe("FIGCAPTION");
    expect(figure?.querySelector("figcaption.uc-org-caption")?.textContent).toBe("Direct reporting lines effective January 2027.");
  });

  it("lets root opt out of default brand accent with tone neutral", () => {
    const { figure } = draw({
      root: {
        title: "Northstar Holdings",
        tone: "neutral",
        badge: "Holding",
        children: [{ title: "Northstar Cloud" }],
      },
    });
    const rootNode = figure?.querySelector(".uc-org-node[data-root]");
    expect(rootNode?.getAttribute("data-tone")).toBeNull();
    expect(rootNode?.querySelector(".uc-org-badge")?.getAttribute("data-tone")).toBeNull();
  });

  it("returns null on empty, null or invalid root data (empty-section rule)", () => {
    expect(render(<OrgChart {...host()} root={null} />).container.innerHTML).toBe("");
    expect(render(<OrgChart {...host()} root={undefined} />).container.innerHTML).toBe("");
    expect(render(<OrgChart {...host()} root={{}} />).container.innerHTML).toBe("");
    expect(render(<OrgChart {...host()} root={{ title: "   " }} />).container.innerHTML).toBe("");
  });
});

describe("OrgChart: responsive narrow pane vs desktop scroll", () => {
  it("switches automatically to indented outline below 460px when tree overflows, and returns to tree on desktop resize", () => {
    room = 358;
    naturalWidth = 560;
    const { figure } = draw({ root: ORG_THREE_LEVEL });
    expect(figure?.getAttribute("data-layout")).toBe("outline");
    expect(figure?.hasAttribute("data-fade-left")).toBe(false);
    expect(figure?.hasAttribute("data-fade-right")).toBe(false);

    room = 680;
    reportResize();
    expect(figure?.getAttribute("data-layout")).toBe("tree");
  });

  it("keeps compact trees top-down even on a narrow pane when they fit", () => {
    room = 358;
    naturalWidth = 280;
    const { figure } = draw({
      root: { title: "Lead", children: [{ title: "A" }, { title: "B" }] },
    });
    expect(figure?.getAttribute("data-layout")).toBe("tree");
  });

  it("keeps wide trees top-down on desktop (>= 460px) and toggles left/right scroll fades", () => {
    room = 680;
    naturalWidth = 960;
    const { figure } = draw({ root: ORG_THREE_LEVEL });
    expect(figure?.getAttribute("data-layout")).toBe("tree");
    expect(figure?.hasAttribute("data-fade-left")).toBe(false);
    expect(figure?.hasAttribute("data-fade-right")).toBe(true);

    const scroller = figure?.querySelector(".uc-org-scroll") as HTMLElement;
    scrollLeft = 120;
    fireEvent.scroll(scroller);
    expect(figure?.hasAttribute("data-fade-left")).toBe(true);
    expect(figure?.hasAttribute("data-fade-right")).toBe(true);

    scrollLeft = 280;
    fireEvent.scroll(scroller);
    expect(figure?.hasAttribute("data-fade-left")).toBe(true);
    expect(figure?.hasAttribute("data-fade-right")).toBe(false);
  });
});

describe("OrgChart: accessibility (.uc-sr tree outline)", () => {
  it("hides the visual diagram and exposes a structured ARIA tree outline", () => {
    const { figure } = draw({ root: ORG_THREE_LEVEL, caption: "Q1 reporting" }, { label: "Engineering tree", description: "Reporting lines" });
    expect(figure).not.toBeNull();
    expect(figure?.getAttribute("aria-label")).toBe("Engineering tree");
    expect(figure?.getAttribute("title")).toBe("Reporting lines");
    expect(figure?.querySelector(".uc-org-scroll")?.getAttribute("aria-hidden")).toBe("true");

    const tree = within(figure as HTMLElement).getByRole("tree", { name: "Engineering tree" });
    expect(tree.className).toBe("uc-sr");
    const items = within(tree).getAllByRole("treeitem");
    expect(items).toHaveLength(7);
    expect(items[0].getAttribute("aria-expanded")).toBe("true");
    expect(items[0].querySelector("span")?.textContent).toBe("Elena Vance (24) — VP Engineering");
    // Leaf node has no aria-expanded.
    const reliability = items.find((item) => item.querySelector("span")?.textContent?.startsWith("Reliability"));
    expect(reliability?.getAttribute("aria-expanded")).toBeNull();
    expect(reliability?.querySelector("span")?.textContent).toBe("Reliability — Tomasz Nowak · Infra, CI & on-call");
  });

  it("falls back to root title as the ARIA tree label when accessibility.label is omitted", () => {
    draw({ root: { title: "Acme Holdings" } });
    expect(screen.getByRole("tree", { name: "Acme Holdings" })).toBeTruthy();
  });
});

describe("OrgChart CSS partial (styles/partials/org-chart.css)", () => {
  const partial = readFileSync(path.resolve(__dirname, "../styles/partials/org-chart.css"), "utf8");
  const stripped = partial.replace(/\/\*[\s\S]*?\*\//g, "");
  const source = readFileSync(path.resolve(__dirname, "OrgChart.tsx"), "utf8");

  it("uses only --uc-* tokens under .ui-card, zero raw hex, zero unsafe motion rules, and reduced-motion switch", () => {
    expect(stripped).not.toMatch(/@import\b/);
    expect(stripped).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(stripped).not.toMatch(/var\(--(?!uc-)[a-z0-9-]+/);
    expect(stripped).not.toMatch(/transition:\s*all/);
    expect(stripped).not.toMatch(/will-change/);
    expect(stripped).not.toMatch(/^\s*opacity:\s*0?\.\d+;/m);
    expect(stripped).toContain("@media (prefers-reduced-motion: reduce)");
    expect(stripped).toContain("transition: none");
  });

  it("styles only .uc-org* classes literally drawn by OrgChart.tsx", () => {
    const classes = [...new Set([...stripped.matchAll(/\.(uc-org[a-z0-9-]*)/g)].map((m) => m[1]))];
    expect(classes.length).toBeGreaterThanOrEqual(10);
    const unused = classes.filter((name) => !new RegExp(`["'\` ]${name}["'\` ]`).test(source));
    expect(unused).toEqual([]);
  });
});
