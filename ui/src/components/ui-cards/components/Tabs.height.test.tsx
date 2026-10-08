/**
 * Tabs hold the height of their tallest panel (planning/ui-cards/lanes/thread-2.md, fault 3). The live hotels card
 * had a tab per hotel, each a different height (291 px between them), and a chat pinned to its bottom moved the
 * whole column on every switch. Every panel now sits in one grid cell under the track: the cell is as tall as the
 * tallest panel, a shorter one sits at its top, and the panels out of view keep their place while drawing
 * nothing and leaving the accessibility tree. jsdom lays nothing out, so the stacking is read from the real
 * stylesheet through the computed style, and the rest through roles.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Tabs from "./Tabs";
import { host } from "./test-host";

/** The Tabs section of the real stylesheet: jsdom's parser stops at the rest of the family's modern syntax. */
const COMPONENTS = readFileSync(path.resolve(__dirname, "../styles/components.css"), "utf8");
const TABS_START = COMPONENTS.indexOf("/* ── Tabs");
const STYLES = COMPONENTS.slice(TABS_START, COMPONENTS.indexOf("/* ── ", TABS_START + 1));
const HOTELS = [{ title: "Explore" }, { title: "Iniala" }, { title: "Casa Ellul" }];

let sheet: HTMLStyleElement;
beforeAll(() => {
  sheet = document.createElement("style");
  sheet.textContent = STYLES;
  document.head.appendChild(sheet);
});
afterAll(() => sheet.remove());

it("reads the Tabs section of the stylesheet", () => {
  expect(TABS_START).toBeGreaterThan(0);
  expect(STYLES).toContain(".ui-card .uc-tabs {");
});

function draw() {
  return render(
    <div className="ui-card">
      <Tabs {...host()} tabs={HOTELS} accessibility={{ label: "Hotels" }}>
        <p>Five stays, side by side.</p>
        <p>Iniala: harbour palazzos, the ION restaurant, rooms from the harbour side.</p>
        <p>Casa Ellul.</p>
      </Tabs>
    </div>,
  );
}

/** Every panel in the one cell, the chosen one drawn and in the accessibility tree, the others laid out and silent. */
function expectStacked(chosen: string) {
  const all = screen.getAllByRole("tabpanel", { hidden: true });
  expect(all).toHaveLength(3);
  const shown = screen.getAllByRole("tabpanel");
  expect(shown).toHaveLength(1);
  expect(shown[0]).toHaveAccessibleName(chosen);
  const stack = all[0].parentElement!;
  expect(getComputedStyle(stack).display).toBe("grid");
  expect(getComputedStyle(stack).alignItems).toBe("start");
  const cells = new Set(all.map((panel) => `${getComputedStyle(panel).gridRow} / ${getComputedStyle(panel).gridColumn}`));
  expect([...cells]).toEqual(["2 / 1"]);
  for (const panel of all) {
    if (panel === shown[0]) {
      expect(panel).not.toHaveAttribute("inert");
      expect(getComputedStyle(panel).visibility).not.toBe("hidden");
      continue;
    }
    // Laid out, so it holds the cell's height, and drawing nothing; inert, so nothing in it takes focus or a click.
    expect(getComputedStyle(panel).display).toBe("block");
    expect(getComputedStyle(panel).visibility).toBe("hidden");
    expect(getComputedStyle(panel).opacity).toBe("0");
    expect(panel).toHaveAttribute("inert");
    expect(panel).toHaveAttribute("aria-hidden", "true");
  }
}

describe("Tabs hold the height of their tallest panel", () => {
  it("lays every panel out in the one cell under the track, the chosen one drawn and the others silent", () => {
    draw();
    expectStacked("Explore");
  });

  it("changes nothing but which panel is drawn when the tab changes", () => {
    draw();
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Iniala" }), { button: 0 });
    expect(screen.getByRole("tab", { name: "Iniala" })).toHaveAttribute("aria-selected", "true");
    expectStacked("Iniala");
    expect(screen.getByRole("tabpanel")).toHaveTextContent("harbour palazzos");
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Casa Ellul" }), { button: 0 });
    expectStacked("Casa Ellul");
  });
});
