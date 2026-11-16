/**
 * Showing a Copy's readers less, on the snapshot it already has: the chat is
 * never read again, so no newer message comes in (`retake-rule.ts`).
 *
 * - Show me as Operator on: the operator is "Operator".
 * - A tool step an older build kept is dropped: a copy shows none.
 *
 * Which files are not shared is no narrowing: the route reads it at each
 * request. Every string is masked again with the stored secrets as they are
 * now, as every update masks. Pure: `narrow.ts` reads and writes the snapshot.
 */

import type { ReadonlyNarrowing } from "./retake-rule.js";
import type { ReadonlyAgentPart, ReadonlyItem, ReadonlySnapshot } from "./types.js";

function narrowParts(parts: readonly ReadonlyAgentPart[], mask: (text: string) => string): ReadonlyAgentPart[] {
  return parts.flatMap((part): ReadonlyAgentPart[] => {
    if (part.type === "text") {
      return [{ type: "text", text: mask(part.text) }];
    }
    return part.type === "image" ? [part] : [];
  });
}

function narrowItem(item: ReadonlyItem, mask: (text: string) => string): ReadonlyItem {
  switch (item.kind) {
    case "operator":
      return { ...item, text: mask(item.text) };
    case "agent":
      return { ...item, parts: narrowParts(item.parts, mask) };
    case "other":
      return { ...item, from: mask(item.from), text: mask(item.text) };
    case "others":
      return { ...item, from: item.from.map(mask) };
  }
}

/** The snapshot with the narrowing applied and every string masked again. */
export function narrowReadonlySnapshot(
  snapshot: ReadonlySnapshot,
  narrowing: ReadonlyNarrowing,
  mask: (text: string) => string,
): ReadonlySnapshot {
  return {
    ...snapshot,
    title: mask(snapshot.title),
    operatorName: narrowing.asOperator ? "Operator" : mask(snapshot.operatorName),
    agentName: mask(snapshot.agentName),
    items: snapshot.items.map((item) => narrowItem(item, mask)),
    files: snapshot.files.map((file) => ({ ...file, name: mask(file.name) })),
  };
}
