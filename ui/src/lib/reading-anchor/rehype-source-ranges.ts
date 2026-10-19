import { lfOffsets } from "./source-text";

type HastNode = {
  type: string;
  position?: { start: { offset?: number }; end: { offset?: number } };
  properties?: Record<string, unknown>;
  children?: HastNode[];
};

/**
 * Tags each top-level block of rendered Markdown with where its text is in the file (`data-source-start` and
 * `data-source-end`, offsets into the file's LF-only text), so the reading view can say which part of the file is in
 * view and where a double-click landed. `file` is the whole file and `base` where the rendered part starts in it,
 * after any frontmatter.
 */
export function rehypeSourceRanges(file: string, base: number) {
  const toLf = lfOffsets(file);
  return () => (tree: HastNode) => {
    for (const node of tree.children ?? []) {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (node.type !== "element" || start === undefined || end === undefined) continue;
      node.properties = { ...node.properties, dataSourceStart: toLf(base + start), dataSourceEnd: toLf(base + end) };
    }
  };
}
