/** @vitest-environment jsdom */
import { act } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { questionChoices, shownChoices } from "@/lib/question-choices";
import { questionBlocks, questionInline, questionPlain } from "@/lib/question-text";
import "./org-chart-entry";

/**
 * The handle an app gets from `PlayerOneUI.orgChart` (`org-chart-entry.tsx`): what the live arc app's tabs rely on. The
 * real pan is driven in a browser (`ui/dev-cards/org-chart-app.shoot.mjs`); jsdom has no layout, so this pins the contract.
 */

type Handle = { update: (nodes: unknown[], options?: { now?: boolean }) => void; focus: (id: string) => boolean; fit: () => boolean; destroy: () => void };
const PlayerOneUI = (window as unknown as { PlayerOneUI: { orgChart: (el: HTMLElement, options: unknown) => Handle } }).PlayerOneUI;

const NODES = [
  { id: "morgan", label: "Morgan", children: [{ id: "birch", label: "Birch" }, { id: "alder", label: "Alder" }] },
];

const mounted: Handle[] = [];
function mount(options: Record<string, unknown> = {}) {
  const element = document.createElement("div");
  document.body.append(element);
  let chart!: Handle;
  act(() => {
    chart = PlayerOneUI.orgChart(element, { nodes: NODES, ...options });
  });
  mounted.push(chart);
  return { element, chart };
}

afterEach(() => {
  for (const chart of mounted.splice(0)) act(() => chart.destroy());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("the handle PlayerOneUI.orgChart returns", () => {
  it("draws every node with its id in data-org-chart-node, which the app's tabs light search matches by", () => {
    const { element } = mount();
    expect([...element.querySelectorAll("[data-org-chart-node]")].map((node) => node.getAttribute("data-org-chart-node")).sort()).toEqual(["alder", "birch", "morgan"]);
  });

  // A-1123-01: arc-live opens an arc's "N more chats" with update(..., { now: true }) while the person is on the chart.
  it("shows an update with now at once while the pointer is on the chart", () => {
    const { element, chart } = mount();
    const section = element.querySelector("[data-org-chart-panel]")!;
    act(() => {
      section.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
    });
    const ids = () => [...element.querySelectorAll("[data-org-chart-node]")].map((node) => node.getAttribute("data-org-chart-node")).sort();
    act(() => chart.update([...NODES, { id: "ash", label: "Ash", kind: "more", count: 3 }], { now: true }));
    expect(ids()).toContain("ash");
    expect(element.querySelector('[data-org-chart-node="ash"] [data-org-chart-face]')).toHaveTextContent("+3");
  });

  it("brings a node it holds into view, each time it is asked, and says so", () => {
    const { chart } = mount();
    let first = false;
    let again = false;
    act(() => {
      first = chart.focus("birch");
    });
    act(() => {
      again = chart.focus("birch");
    });
    expect([first, again]).toEqual([true, true]);
  });

  it("moves nothing for an id it does not hold, and for a chart that is gone", () => {
    const { chart } = mount();
    let unknown = true;
    act(() => {
      unknown = chart.focus("nobody");
    });
    expect(unknown).toBe(false);
    act(() => chart.destroy());
    mounted.splice(mounted.indexOf(chart), 1);
    let gone = true;
    act(() => {
      gone = chart.focus("birch");
    });
    expect(gone).toBe(false);
  });
});

describe("the chart's fit", () => {
  it("is asked for on open with `fit: true`, and again by chart.fit(), which says whether there was a chart to fit", () => {
    const { chart } = mount({ fit: true });
    let first = false;
    act(() => {
      first = chart.fit();
    });
    expect(first).toBe(true);
  });

  it("moves nothing for a chart with no nodes, one that does not zoom, or one that is gone", () => {
    const empty = mount({ nodes: [] });
    const still = mount({ zoom: false });
    const gone = mount();
    act(() => gone.chart.destroy());
    mounted.splice(mounted.indexOf(gone.chart), 1);
    const answers: boolean[] = [];
    act(() => {
      answers.push(empty.chart.fit(), still.chart.fit(), gone.chart.fit());
    });
    expect(answers).toEqual([false, false, false]);
  });
});

describe("a node's face", () => {
  it("is the picture at the address it was given, and the name's first letter in its place when the picture will not load", () => {
    const { element } = mount({ nodes: [{ id: "ada", label: "Ada 09c5c458", face: "/__avatars__/ada" }] });
    const node = () => element.querySelector('[data-org-chart-node="ada"]') as HTMLElement;
    const img = node().querySelector("img") as HTMLImageElement;
    expect(img.getAttribute("src")).toBe("/__avatars__/ada");
    act(() => {
      img.dispatchEvent(new Event("error"));
    });
    expect(node().querySelector("img")).toBeNull();
    expect(node().textContent).toContain("A");
  });
});

// A-1126-29: Live arc's question cards read the question with the web UI's own readers, from the bundle it already loads.
describe("the question readers beside the chart", () => {
  type Readers = {
    orgChart: unknown;
    questionText: { blocks: unknown; inline: unknown; plain: unknown };
    questionChoices: { choices: unknown; shown: unknown };
  };
  const ui = () => (window as unknown as { PlayerOneUI: Readers }).PlayerOneUI;

  it("are the web UI's own functions, not copies: PlayerOneUI.questionText and PlayerOneUI.questionChoices", () => {
    expect(ui().questionText).toEqual({ blocks: questionBlocks, inline: questionInline, plain: questionPlain });
    expect(ui().questionText.blocks).toBe(questionBlocks);
    expect(ui().questionText.inline).toBe(questionInline);
    expect(ui().questionText.plain).toBe(questionPlain);
    expect(ui().questionChoices).toEqual({ choices: questionChoices, shown: shownChoices });
    expect(ui().questionChoices.choices).toBe(questionChoices);
    expect(ui().questionChoices.shown).toBe(shownChoices);
  });

  it("leave the chart where it was, and nothing on the global can be changed by an app", () => {
    expect(typeof ui().orgChart).toBe("function");
    expect([Object.isFrozen(ui()), Object.isFrozen(ui().questionText), Object.isFrozen(ui().questionChoices)]).toEqual([true, true, true]);
  });

  it("read a context with a list and a link through the global as the web UI reads it", () => {
    const blocks = (ui().questionText.blocks as typeof questionBlocks)("**Ship** it:\n- today\n- https://example.com/plan");
    expect(blocks).toEqual([
      { t: "p", children: [{ t: "strong", children: [{ t: "text", text: "Ship" }] }, { t: "text", text: " it:" }] },
      { t: "ul", items: [[{ t: "text", text: "today" }], [{ t: "link", href: "https://example.com/plan", children: [{ t: "text", text: "https://example.com/plan" }] }]] },
    ]);
  });
});
