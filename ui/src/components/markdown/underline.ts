import type { MdNode } from "./round-trip";

/**
 * Underline in the rich Markdown editor. Markdown has no underline, so it is written as HTML, `<u>text</u>`, which
 * GitHub, Obsidian, the email renderer and most Markdown readers draw. Plate's own rule writes it as an MDX tag the
 * Markdown writer cannot write, which threw on every save after one underline (#83).
 */

/** The mdast node an underline is read into and written from; Plate maps the type `u` to its underline mark. */
export const UNDERLINE_NODE = "u";

const OPEN = "<u>";
const CLOSE = "</u>";

function isTag(node: MdNode | undefined, tag: string): boolean {
  return node?.type === "html" && typeof node.value === "string" && node.value.trim().toLowerCase() === tag;
}

/**
 * Text-level children with each `<u>` ... `</u>` pair of inline HTML turned into one underline node holding what is
 * between them. A tag without its partner, an empty pair or a pair with another `<u>` inside stays HTML, which the
 * editor keeps as a raw piece.
 */
export function groupUnderlines(children: MdNode[]): MdNode[] {
  const out: MdNode[] = [];
  for (let index = 0; index < children.length; index++) {
    const child = children[index] as MdNode;
    if (isTag(child, OPEN)) {
      const close = children.findIndex((other, at) => at > index && isTag(other, CLOSE));
      const inner = close > index ? children.slice(index + 1, close) : [];
      if (inner.length > 0 && !inner.some((other) => isTag(other, OPEN))) {
        const end = children[close]?.position?.end;
        out.push({ type: UNDERLINE_NODE, children: inner, ...(child.position && end ? { position: { start: child.position.start, end } } : {}) });
        index = close;
        continue;
      }
    }
    out.push(child);
  }
  return out;
}

interface PhrasingWriter {
  containerPhrasing: (parent: MdNode, info: Record<string, unknown>) => string;
}

/** The writer's handler for an underline node: its text between `<u>` and `</u>`. */
export function writeUnderline(node: MdNode, _parent: unknown, state: PhrasingWriter, info: Record<string, unknown>): string {
  return `${OPEN}${state.containerPhrasing(node, { ...info, before: ">", after: "<" })}${CLOSE}`;
}
