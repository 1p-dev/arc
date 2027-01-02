import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// The todo list's stylesheet (components/chat/todo-list.css) reuses the card tokens and shared rules rather than
// restating them, keeps the list free of a box, and runs nothing at idle (dev-skills ui-tokens, ui-surfaces, ui-motion).
const chatDir = path.resolve(__dirname, "../components/chat");
const stylesDir = path.resolve(__dirname, "../components/ui-cards/styles");
const strip = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");
const css = strip(readFileSync(path.join(chatDir, "todo-list.css"), "utf8"));
const component = readFileSync(path.join(chatDir, "TodoCard.tsx"), "utf8");

/** Each rule's selector and body, @-blocks flattened. */
function rules(text: string): { selector: string; body: string }[] {
  return [...text.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({ selector: match[1].trim(), body: match[2] }));
}

describe("todo-list.css", () => {
  it("is loaded by the component after the card tokens and the shared surfaces it builds on", () => {
    const sheets = [...component.matchAll(/^import "([^"]+\.css)";/gm)].map((match) => match[1]);
    expect(sheets).toEqual([
      "@/components/ui-cards/styles/tokens.css",
      "@/components/ui-cards/styles/surfaces.css",
      "./todo-list.css",
    ]);
    // The tokens live under the .ui-card root, so the list's root carries it.
    expect(component).toMatch(/className="ui-card todo-list"/);
  });

  it("keeps no place at the end of the title line where there is no icon", () => {
    expect(rules(css).find((rule) => rule.selector === ".ui-card .todo-head-end:empty")?.body).toMatch(/display:\s*none/);
  });

  it("scopes every rule under .ui-card", () => {
    for (const rule of rules(css)) {
      for (const part of rule.selector.split(/,(?![^(]*\))/)) expect(part.trim(), rule.selector).toMatch(/^\.ui-card[ .]/);
    }
  });

  it("takes every colour from a card token and defines none of its own", () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(css).not.toMatch(/\b(rgb|rgba|hsl|hsla|oklch|color-mix)\(/);
    expect(css.match(/var\(--(?!uc-)[a-z0-9-]+/g) ?? []).toEqual([]);
    expect(css).not.toMatch(/--uc-[a-z0-9-]+\s*:/);
    for (const rule of rules(css)) {
      for (const [, value] of rule.body.matchAll(/(?:^|;)\s*color:\s*([^;]+)/g)) expect(value.trim(), rule.selector).toMatch(/^var\(--uc-/);
    }
  });

  it("copies no rule from the card stylesheet family", () => {
    for (const file of ["tokens.css", "surfaces.css", "chat.css", "components.css", "motion.css"]) {
      const family = strip(readFileSync(path.join(stylesDir, file), "utf8"));
      const selectors = new Set(rules(family).flatMap((rule) => rule.selector.split(/,(?![^(]*\))/).map((part) => part.trim())));
      for (const rule of rules(css)) {
        for (const part of rule.selector.split(/,(?![^(]*\))/)) expect(selectors.has(part.trim()), `${part.trim()} is in ${file}`).toBe(false);
      }
    }
  });

  it("draws no box: no border, background, shadow or padding around the list, no hairline between rows", () => {
    expect(css).not.toMatch(/\bborder(-[a-z]+)?\s*:/);
    expect(css).not.toMatch(/\bbackground(-color)?\s*:/);
    expect(css).not.toMatch(/\bbox-shadow\s*:/);
    expect(css).not.toMatch(/\boutline\s*:/);
    const root = rules(css).find((rule) => rule.selector === ".ui-card.todo-list");
    expect(root?.body.replace(/\s+/g, " ").trim()).toBe("margin: 12px 0;");
  });

  it("stands two lists in one reply 20px apart, wider than the gaps inside a list", () => {
    const between = rules(css).find((rule) => rule.selector === ".ui-card.todo-list:is(.todo-place + .todo-place > *)");
    expect(between?.body.trim()).toBe("margin-top: 20px;");
  });

  it("dims text through colour, keeps opacity for the marks' crossfade only, and loops nothing", () => {
    for (const rule of rules(css)) {
      if (/opacity\s*:/.test(rule.body)) expect(rule.selector, "opacity outside the marks").toMatch(/\.todo-mark/);
    }
    expect(css).not.toMatch(/\banimation\s*:/);
    expect(css).not.toMatch(/@keyframes/);
    expect(css).not.toMatch(/will-change/);
  });

  it("crossfades a change of state within 200 ms, colour and opacity only, never `all`; only a detail's chevron turns", () => {
    const transitions = rules(css).flatMap((rule) =>
      [...rule.body.matchAll(/transition\s*:\s*([^;]+);/g)].map((match) => ({ selector: rule.selector, value: match[1].trim() })),
    );
    expect(transitions.length).toBeGreaterThan(0);
    for (const { selector, value } of transitions) {
      // Reduced motion stills the chevron's turn.
      if (value === "none") {
        expect(selector).toBe(".ui-card .todo-chev");
        continue;
      }
      const [property, duration] = value.split(/\s+/);
      expect(selector === ".ui-card .todo-chev" ? ["transform"] : ["color", "opacity"], value).toContain(property);
      expect(Number.parseFloat(duration) * (duration.endsWith("ms") ? 1 : 1000), value).toBeLessThanOrEqual(200);
      expect(value).toMatch(/var\(--uc-ease\)/);
    }
  });

  it("holds a phone's narrow column: text breaks rather than overflows, and the mark keeps to the first line without `lh`", () => {
    const body = (selector: string) => rules(css).find((rule) => rule.selector === selector)?.body ?? "";
    for (const selector of [".ui-card .todo-title", ".ui-card .todo-text", ".ui-card .todo-note", ".ui-card .todo-detail-text"]) expect(body(selector), selector).toMatch(/overflow-wrap:\s*anywhere/);
    for (const selector of [".ui-card .todo-item", ".ui-card .todo-body"]) expect(body(selector), selector).toMatch(/min-width:\s*0/);
    // A pixel line box first (text-sm's 20px, text-base's 24px), then `1lh` where the browser has it.
    expect(body(".ui-card .todo-mark")).toMatch(/height:\s*20px;\s*height:\s*1lh;/);
    expect(body(".ui-card .todo-spinner")).toMatch(/height:\s*24px;\s*height:\s*1lh;/);
    // Nothing fixes a width that a 320px column could not hold.
    expect(css).not.toMatch(/(?:^|[;{\s])(?:min-)?width:\s*(?!0\b)\d/);
  });

  it("colours the marks as the demo's status list and stepper: success, brand, muted, and the danger text tone", () => {
    const color = (selector: string) => rules(css).find((rule) => rule.selector === selector)?.body.match(/color:\s*([^;]+);/)?.[1];
    expect(color(".ui-card .todo-mark-done")).toBe("var(--uc-success)");
    expect(color(".ui-card .todo-mark-active")).toBe("var(--uc-brand)");
    expect(color(".ui-card .todo-mark-pending")).toBe("var(--uc-muted-fg)");
    // The dark theme's danger fill is too dim for a stroke (tokens.css, the stepper's error ring).
    expect(color(".ui-card .todo-mark-failed")).toBe("var(--uc-danger-fg)");
  });

  it("shows exactly one mark for each of the tool's four states", () => {
    for (const [status, mark] of [
      ["pending", "pending"],
      ["in_progress", "active"],
      ["completed", "done"],
      ["failed", "failed"],
    ]) {
      expect(css).toContain(`.ui-card .todo-item[data-status="${status}"] .todo-mark-${mark}`);
    }
  });
});
