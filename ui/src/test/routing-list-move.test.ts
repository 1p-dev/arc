import { describe, expect, it } from "vitest";

import {
  listsFromRows,
  moveRoutingRow,
  normaliseRows,
  rowsFromLists,
  rowsIn,
  type PlacedRow,
} from "@/lib/routableListMove";

const row = (id: string, place: PlacedRow["place"]): PlacedRow => ({ id, place });
const shape = (rows: readonly PlacedRow[]) => rows.map((r) => `${r.place === "routable" ? "+" : "-"}${r.id}`).join(" ");

const base = [row("a", "routable"), row("b", "routable"), row("c", "routable"), row("x", "notRoutable"), row("y", "notRoutable")];

describe("a row is in one place only", () => {
  it("a row given twice in one place is one row", () => {
    expect(shape(normaliseRows([row("a", "routable"), row("b", "routable"), row("a", "routable")]))).toBe("+a +b");
  });

  it("a row given to both places goes to the place that cannot bill by itself", () => {
    expect(shape(normaliseRows([row("a", "routable"), row("b", "routable"), row("a", "notRoutable")]))).toBe("+b -a");
    expect(shape(normaliseRows([row("a", "notRoutable"), row("a", "routable")]))).toBe("-a");
  });

  it("two lists with a shared row make one set with the row once, only when picked", () => {
    const set = rowsFromLists([{ id: "a" }, { id: "b" }], [{ id: "b" }, { id: "c" }]);
    expect(shape(set)).toBe("+a -b -c");
    const lists = listsFromRows(set);
    const both = lists.routable.filter((r) => lists.notRoutable.some((n) => n.id === r.id));
    expect(both).toEqual([]);
  });
});

describe("moveRoutingRow", () => {
  it("moves inside a place as a remove then an insert", () => {
    expect(shape(moveRoutingRow(base, "a", { place: "routable", index: 2 }))).toBe("+b +c +a -x -y");
    expect(shape(moveRoutingRow(base, "c", { place: "routable", index: 0 }))).toBe("+c +a +b -x -y");
  });

  it("a move across the line moves: the row leaves its place and is in the other, once", () => {
    const down = moveRoutingRow(base, "b", { place: "notRoutable", index: 1 });
    expect(shape(down)).toBe("+a +c -x -b -y");
    const up = moveRoutingRow(base, "y", { place: "routable", index: 1 });
    expect(shape(up)).toBe("+a +y +b +c -x");
    for (const set of [down, up]) expect(new Set(set.map((r) => r.id)).size).toBe(set.length);
  });

  it("an index past the end appends, and one below zero goes first", () => {
    expect(shape(moveRoutingRow(base, "x", { place: "routable", index: 99 }))).toBe("+a +b +c +x -y");
    expect(shape(moveRoutingRow(base, "x", { place: "routable", index: -3 }))).toBe("+x +a +b +c -y");
  });

  it("moving the last routable row down empties the upper place and fills the lower one", () => {
    const one = [row("a", "routable"), row("x", "notRoutable")];
    const moved = moveRoutingRow(one, "a", { place: "notRoutable", index: 0 });
    expect(rowsIn(moved, "routable")).toEqual([]);
    expect(shape(moved)).toBe("-a -x");
  });

  it("answers the same array for a move that changes nothing or an unknown row", () => {
    expect(moveRoutingRow(base, "b", { place: "routable", index: 1 })).toBe(base);
    expect(moveRoutingRow(base, "zzz", { place: "routable", index: 0 })).toBe(base);
  });

  it("repairs a set that held a row in both places before it moves anything", () => {
    const broken = [row("a", "routable"), row("b", "routable"), row("b", "notRoutable")];
    expect(shape(moveRoutingRow(broken, "a", { place: "notRoutable", index: 0 }))).toBe("-a -b");
  });
});
