/** @vitest-environment jsdom */
/**
 * FactList's pairs (planning/ui-cards/lanes/responsive.md, fault 2). In the operator's booking-style card (chat
 * bc30294b) a FactList with `columns: 2` sat in a column about 360 px wide: four tracks squeezed every value into a
 * stack ("Spa · three / restaurants"), and a value beside a taller one sat about half a line under its label, because
 * the value was a flex box centring its text in the grid row the taller value set.
 *
 * The rule now: each label and its value on one baseline; the label column as wide as its longest label, the value
 * taking the rest and wrapping under itself; two columns of pairs only when the list's own width gives each column
 * 220 px, decided by a container query on the list, so `columns: 2` alone draws one column. jsdom evaluates no
 * container query, so the cascade read here is the list's own rules at the top of components.css (what a list
 * narrower than two such columns is drawn with); cards.test.ts pins the query, the gallery's shots show both forms.
 */
import fs from "node:fs";
import path from "node:path";
import { render } from "@testing-library/react";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import FactList from "./FactList";
import { host } from "./test-host";

const STYLES = path.resolve(__dirname, "../styles/components.css");

/** The top-level rules of components.css that style the fact list; at-rules are left out. */
function factRules(): string {
  const text = fs.readFileSync(STYLES, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const out: string[] = [];
  let index = 0;
  for (;;) {
    const open = text.indexOf("{", index);
    if (open < 0) break;
    const head = text.slice(index, open).trim();
    let depth = 1;
    let cursor = open + 1;
    for (; depth > 0; cursor += 1) {
      if (text[cursor] === "{") depth += 1;
      if (text[cursor] === "}") depth -= 1;
    }
    if (!head.startsWith("@") && /\.uc-facts/.test(head)) out.push(text.slice(index, cursor).trim());
    index = cursor;
  }
  return out.join("\n");
}

let sheet: HTMLStyleElement;
beforeAll(() => {
  sheet = document.createElement("style");
  sheet.textContent = factRules();
  document.head.appendChild(sheet);
});
afterAll(() => sheet.remove());

/** A FactList as a card draws it: inside the `.ui-card` root every card rule is scoped under. */
const draw = (props: Partial<Parameters<typeof FactList>[0]>) =>
  render(
    <div className="ui-card">
      <FactList {...host()} facts={HOTEL} {...props} />
    </div>,
  );

const HOTEL = [
  { label: "Style", value: "5-star · 74 rooms" },
  { label: "On site", value: "Spa · three restaurants" },
  { label: "Check-in", value: "From 15:00", icon: "clock" },
  { label: "Parking", value: true },
];

describe("FactList's pairs", () => {
  it("is its own size container: the root holds the list and carries the view's name and the weight", () => {
    const { container } = draw({ columns: 2, weight: 2 });
    const root = container.firstElementChild?.firstElementChild as HTMLElement;
    expect(root).toHaveAttribute("data-view", "FactList");
    expect(root).toHaveClass("uc-facts-wrap");
    expect(root.style.flex).toBe("2 1 0%");
    const list = root.querySelector(":scope > dl.uc-facts");
    expect(list).not.toBeNull();
    // The prop says two columns may be used; the room the list has decides.
    expect(list).toHaveAttribute("data-columns", "2");
  });

  it("draws one column of pairs, label then value, when only the prop asks for two", () => {
    const { container } = draw({ columns: 2 });
    const list = container.querySelector("dl.uc-facts") as HTMLElement;
    expect(getComputedStyle(list).gridTemplateColumns).toBe("auto minmax(0, 1fr)");
  });

  it("puts each label and its value on one baseline: the row aligns by baseline and the value is a block of text", () => {
    const { container } = draw({ columns: 2 });
    const list = container.querySelector("dl.uc-facts") as HTMLElement;
    expect(getComputedStyle(list).alignItems).toBe("baseline");
    for (const value of list.querySelectorAll("dd")) expect(getComputedStyle(value).display).toBe("block");
  });

  it("keeps a value's icon inline before its words, so a long value wraps under itself and never under its label", () => {
    const { container } = draw({});
    const value = [...container.querySelectorAll("dd")].find((dd) => dd.textContent === "From 15:00") as HTMLElement;
    expect(value.firstElementChild?.matches("svg.uc-icon")).toBe(true);
    expect(getComputedStyle(value).display).toBe("block");
    // The label and the value are the grid's two cells of one row: nothing of the value can reach the label's column.
    expect(value.previousElementSibling?.tagName).toBe("DT");
    expect(getComputedStyle(value).overflowWrap).toBe("anywhere");
  });
});
