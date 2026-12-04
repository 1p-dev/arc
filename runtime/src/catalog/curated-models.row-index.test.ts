import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { curatedCanonicalModelId, curatedEffortSpec } from "./curated-models.js";

/**
 * Row lookups answer from an index of the catalogue in hand instead of scanning every row group per call (whole-scan
 * audit, row 3: a route resolution looks rows up per candidate). The index must answer exactly as the scans did: an
 * exact id first, then an id or other id ignoring case, the first row in catalogue order winning; and for the fuzzy
 * lookup, the longest row id a dated snapshot or tag extends.
 */

type Row = ReturnType<typeof realCatalogue.all>[number]["row"];

const rows = realCatalogue.all().map((handle) => handle.row);

/** The scan findCuratedRow ran before the index. */
function scanExact(provider: string, id: string): Row | undefined {
  const own = rows.filter((row) => row.provider === provider);
  return (
    own.find((row) => row.id === id) ??
    own.find((row) => [row.id, ...(row.otherIds ?? [])].some((name) => name.toLowerCase() === id.toLowerCase()))
  );
}

function namesToTry(row: Row): string[] {
  const names = [row.id, ...(row.otherIds ?? [])];
  return [...names, ...names.map((name) => name.toUpperCase()), `${row.id}-20260630`, `${row.id}-not-a-row`];
}

describe("the curated row index", () => {
  it("answers every name of every shipped row as the scan did", () => {
    expect(rows.length).toBeGreaterThan(50);
    let asked = 0;
    for (const row of rows) {
      for (const name of namesToTry(row)) {
        expect(curatedCanonicalModelId(row.provider, name), `${row.provider}/${name}`).toBe(
          scanExact(row.provider, name)?.id ?? name,
        );
        asked += 1;
      }
    }
    expect(asked).toBeGreaterThan(rows.length * 4);
  });

  it("never answers for another provider's row or an unknown id", () => {
    const [first] = rows;
    const other = rows.find((row) => row.provider !== first.provider && !scanExact(row.provider, first.id));
    expect(other).toBeDefined();
    expect(curatedCanonicalModelId(other?.provider ?? "", first.id)).toBe(first.id);
    expect(curatedEffortSpec(first.provider, "no-such-model-anywhere")).toBeUndefined();
  });

  it("reads a dated snapshot as its row, the longest row id it extends winning", () => {
    for (const row of rows) {
      const own = rows.filter((candidate) => candidate.provider === row.provider);
      const snapshot = `${row.id}-20260630`;
      // The longest row id that the snapshot extends: the row itself unless a longer sibling also prefixes it.
      const longest = own
        .filter((candidate) => snapshot.toLowerCase().startsWith(`${candidate.id.toLowerCase()}-`))
        .toSorted((a, b) => b.id.length - a.id.length)[0];
      if (!scanExact(row.provider, snapshot) && longest) {
        expect(curatedEffortSpec(row.provider, snapshot), snapshot).toEqual(
          curatedEffortSpec(row.provider, longest.id),
        );
      }
    }
  });
});
