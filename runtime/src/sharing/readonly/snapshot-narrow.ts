/**
 * Showing a Copy's readers less, on the snapshot it already has: the chat is
 * never read again, so no newer message comes in (`retake-rule.ts`).
 *
 * - A tool step an older build kept is dropped: a copy shows none.
 * - Show me as Operator on: the operator is "Operator".
 * - Files off, or taken off the picks: those files are no longer offered, and
 *   the store leaves their bytes behind (`narrow.ts`). A file the messages
 *   themselves carry is not an offered file and stays.
 *
 * Every string is masked again with the stored secrets as they are now, as
 * every update masks. Pure: `narrow.ts` reads and writes the snapshot.
 */

import { readonlyFileAddress } from "./file-id.js";
import type { ReadonlyNarrowing } from "./retake-rule.js";
import type { ReadonlyAgentPart, ReadonlyFilePick, ReadonlyItem, ReadonlySnapshot } from "./types.js";

export type NarrowedSnapshot = {
  snapshot: ReadonlySnapshot;
  /** The places of the files no longer offered. */
  removed: number[];
  /** With `keepFiles`, the picks the snapshot still offers, in their new order; otherwise null. */
  present: ReadonlyFilePick[] | null;
};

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

/** The offered files that stay, matched to the picks by address: in the picks' order, each once. */
function keptFiles(
  snapshot: ReadonlySnapshot,
  keep: readonly ReadonlyFilePick[],
  idOfPick: (pick: ReadonlyFilePick) => string,
): { shared: number[]; present: ReadonlyFilePick[] } {
  // A snapshot an older build wrote has no ids to match a pick by, so every offered file goes:
  // the side that shows less. Update copy offers the picks again.
  const byAddress = new Map(
    (snapshot.shared ?? []).map((index) => [readonlyFileAddress(snapshot.files, index), index]),
  );
  const shared: number[] = [];
  const present: ReadonlyFilePick[] = [];
  for (const pick of keep) {
    const index = byAddress.get(idOfPick(pick));
    if (index !== undefined && !shared.includes(index)) {
      shared.push(index);
      present.push(pick);
    }
  }
  return { shared, present };
}

/** The snapshot with the narrowing applied and every string masked again. */
export function narrowReadonlySnapshot(
  snapshot: ReadonlySnapshot,
  narrowing: ReadonlyNarrowing,
  idOfPick: (pick: ReadonlyFilePick) => string,
  mask: (text: string) => string,
): NarrowedSnapshot {
  const offered = snapshot.shared ?? [];
  const kept = narrowing.keepFiles === null ? null : keptFiles(snapshot, narrowing.keepFiles, idOfPick);
  const shared = kept?.shared ?? offered;
  const removed = offered.filter((index) => !shared.includes(index));
  return {
    snapshot: {
      ...snapshot,
      title: mask(snapshot.title),
      operatorName: narrowing.asOperator ? "Operator" : mask(snapshot.operatorName),
      agentName: mask(snapshot.agentName),
      items: snapshot.items.map((item) => narrowItem(item, mask)),
      files: snapshot.files.map((file, index) =>
        removed.includes(index)
          ? { ...file, name: mask(file.name), bytes: 0, left: "missing" as const }
          : { ...file, name: mask(file.name) },
      ),
      shared,
    },
    removed,
    present: kept?.present ?? null,
  };
}
