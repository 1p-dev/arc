/**
 * A choice whose child template is only a link or a button names no option, so each option keeps its picture, title and
 * words and the control goes under them. Six website style cards once read "See this style" and nothing else, because
 * any child template replaced the option's own fields. Drawn through the real surface: the host decides what the child
 * holds, the view draws it.
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import UiSurface from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";

const STYLES = [
  { value: "paper", title: "Warm paper", description: "Serif, cream and quiet", image: "https://example.com/paper.png", source: "https://example.com/paper" },
  { value: "ink", title: "Dark ink", description: "Sharp grotesk, mono labels", image: "https://example.com/ink.png", source: "https://example.com/ink" },
];
const PICK = { id: "root", component: "ChoiceCards", options: { path: "/styles" }, value: { path: "/pick" }, variant: "mutuallyExclusive" };
const LINK = { id: "see", component: "Link", label: "See this style", href: { path: "source" } };

function record(components: CardSpec["components"]): CardRecord {
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: "ui_controlchild00000001",
    sessionKey: "agent:main:aa:test",
    projectId: null,
    title: "The look",
    spec: { components },
    data: { styles: STYLES },
    finalActions: [],
    wait: false,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: "2026-12-26T00:00:00.000Z",
    updatedAt: "2026-12-26T00:00:00.000Z",
    answeredEntryId: null,
  };
}

async function draw(components: CardSpec["components"], ready: string) {
  const openLink = vi.fn();
  const view = render(<UiSurface card={record(components)} onAction={vi.fn()} openLink={openLink} readOnly={false} live />);
  await screen.findAllByText(ready);
  const pictures = () => [...view.container.querySelectorAll("img")].map((img) => img.getAttribute("src"));
  return { openLink, pictures, ...view };
}

const template = (componentId: string) => ({ componentId, path: "/styles" });

describe("a choice whose child is only a link or a button", () => {
  for (const [name, columns] of [["two columns", 2], ["rows", 1]] as const) {
    it(`draws each option's picture, title and words above the link (${name})`, async () => {
      const { pictures } = await draw([{ ...PICK, columns, children: template("see") }, LINK], "See this style");
      for (const style of STYLES) {
        expect(screen.getByText(style.title)).toBeTruthy();
        expect(screen.getByText(style.description)).toBeTruthy();
      }
      expect(pictures()).toEqual(STYLES.map((style) => style.image));
      expect(screen.getAllByText("See this style")).toHaveLength(2);
    });
  }

  it("is still so when the link sits inside a layout", async () => {
    await draw([{ ...PICK, columns: 2, children: template("foot") }, { id: "foot", component: "Row", children: ["see"] }, LINK], "See this style");
    expect(screen.getByText("Warm paper")).toBeTruthy();
    expect(screen.getByText("Dark ink")).toBeTruthy();
  });

  it("keeps the link's own press and the option's pick apart", async () => {
    const { openLink } = await draw([{ ...PICK, columns: 2, children: template("see") }, LINK], "See this style");
    fireEvent.click(screen.getAllByText("See this style")[1]);
    expect(openLink).toHaveBeenCalledWith("https://example.com/ink");
    expect(screen.getAllByRole("radio").map((radio) => radio.getAttribute("aria-checked"))).toEqual(["false", "false"]);
    fireEvent.click(screen.getByText("Warm paper"));
    expect(screen.getAllByRole("radio").map((radio) => radio.getAttribute("aria-checked"))).toEqual(["true", "false"]);
  });

  it("leaves a child that says something of its own in place of the option's fields", async () => {
    const { pictures } = await draw(
      [
        { ...PICK, columns: 1, children: template("row") },
        { id: "row", component: "Column", children: ["name", "see"] },
        { id: "name", component: "Text", text: { path: "value" } },
        LINK,
      ],
      "See this style",
    );
    expect(screen.getByText("paper")).toBeTruthy();
    expect(screen.queryByText("Warm paper")).toBeNull();
    expect(pictures()).toEqual([]);
  });
});
