/**
 * Which of the real stylesheet's `display: none` rules reach an element, for a jsdom test: jsdom lays nothing out, and
 * a stylesheet injected whole cannot be used here, because jsdom's selector engine (nwsapi) scopes `:has()` by the
 * tested element's id. It throws when that id holds a colon (Radix's ids from React's `useId`, `radix-:r0:`), which
 * Radix's own `getComputedStyle` calls hit on every commit, and with no id it reads `:has(+ x)` against the whole of
 * the parent rather than the next sibling. So a test reads the rules' selectors from components.css and matches them
 * against an element and its ancestors, each given a plain id for the match when it has none, as the strip and grid
 * tests read theirs. Browsers need none of this; the shots in planning/ui-cards/lanes/row-details-2.md are the real
 * cascade. Nothing here ships.
 */
import fs from "node:fs";
import path from "node:path";

const STYLES = path.resolve(__dirname, "../styles/components.css");

/** The top-level rules of components.css as `{ selector, body }`; at-rule blocks are left out. */
export function topRules(): Array<{ selector: string; body: string }> {
  const text = fs.readFileSync(STYLES, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const out: Array<{ selector: string; body: string }> = [];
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
    if (!head.startsWith("@")) out.push({ selector: head, body: text.slice(open + 1, cursor - 1) });
    index = cursor;
  }
  return out;
}

/**
 * The selectors of the rules that make what draws nothing take no box (DECISIONS 79, lane cards-row-details-2): a
 * disclosure or a choice row's detail over a body with nothing in it, a heading over a list with no items, the list,
 * a block of the two, and a table's row holding an empty pick.
 */
export const DRAWS_NOTHING_SELECTORS: readonly string[] = topRules()
  .filter(({ selector, body }) => /display:\s*none/.test(body) && /uc-disc-inner :not\(|:empty/.test(selector))
  .map(({ selector }) => selector);

let serial = 0;

/** Whether one of those rules hides the element or an ancestor of it. An element a rule cannot be about (a Radix id) is passed over. */
export function hiddenByRule(element: Element | null | undefined): boolean {
  for (let node = element ?? null; node; node = node.parentElement) {
    const plain = !node.hasAttribute("id");
    if (plain) node.setAttribute("id", `scope-${(serial += 1)}`);
    try {
      if (DRAWS_NOTHING_SELECTORS.some((selector) => node?.matches(selector))) return true;
    } catch {
      // nwsapi throws on `:has()` for an element whose id holds a colon; no rule here is about such an element.
    } finally {
      if (plain) node.removeAttribute("id");
    }
  }
  return false;
}

/** Whether the element is there and no rule hides it. */
export const drawn = (element: Element | null | undefined): boolean => Boolean(element) && !hiddenByRule(element);
