/**
 * The channel reading of a choice whose child template is only a link: the option's title and words lead the line, as
 * the web card draws them (`ChoiceCards.control-child.test.tsx`), where the line was once the link's words alone.
 */
import { describe, expect, it } from "vitest";
import { validateCardStructure } from "../../canon/a2ui-chat-catalogue.mjs";
import type { CardSpec } from "../types.js";
import { projectCard } from "./projection.js";

const data = {
  styles: [
    { value: "paper", title: "Warm paper", description: "Serif, cream and quiet", source: "https://example.com/paper" },
    { value: "ink", title: "Dark ink", description: "Sharp grotesk, mono labels", source: "https://example.com/ink" },
  ],
};

function shown(child: CardSpec["components"]): string {
  const stored = validateCardStructure({
    components: [
      {
        id: "root",
        component: "ChoiceCards",
        options: { path: "/styles" },
        value: { path: "/pick" },
        children: { componentId: "see", path: "/styles" },
      },
      ...child,
    ],
    data,
  });
  if (!stored.ok) {
    throw new Error(JSON.stringify(stored.errors));
  }
  return projectCard({
    uiId: "ui_abcdefghijklmnopqrst",
    title: "The look",
    spec: stored.card as CardSpec,
    data,
    finalActions: [],
    wait: false,
    revision: 1,
  }).text;
}

describe("a choice whose child is only a link, as a channel message", () => {
  it("names each option before its link", () => {
    const text = shown([{ id: "see", component: "Link", label: "See this style", href: { path: "source" } }]);
    expect(text).toContain("Warm paper");
    expect(text).toContain("Serif, cream and quiet");
    expect(text).toContain("[See this style](https://example.com/paper)");
    expect(text.indexOf("Warm paper")).toBeLessThan(text.indexOf("(https://example.com/paper)"));
    expect(text).toContain("Dark ink");
  });

  it("leaves a child with words of its own as the line", () => {
    const text = shown([{ id: "see", component: "Text", text: { path: "value" } }]);
    expect(text).toContain("• paper");
    expect(text).not.toContain("Warm paper");
  });
});
