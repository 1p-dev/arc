/**
 * What a row subscribes to (`components/chat/thread-layout-store.ts`) and the log a turn's footer opens to
 * (`components/assistant-ui/thread/turn-log.ts`).
 */
import { describe, expect, it, vi } from "vitest";
import { joinTurnLog } from "@/components/assistant-ui/thread/turn-log";
import { RowViewStore, SHOW_VIEW, type RowView, type TurnPieceLog } from "@/components/chat/thread-layout-store";
import type { ProgressEntry } from "@/lib/progress-entries";

const entry = (id: string): ProgressEntry => ({ id, kind: "tool", label: id, status: "done" });
const piece = (rowId: string, ...ids: string[]): TurnPieceLog => ({ rowId, at: 1, entries: ids.map(entry) });

describe("a row's view", () => {
  const view = (draw: RowView["draw"]): RowView => ({ draw, footer: "none" });

  it("is what the thread always drew until the layout says otherwise", () => {
    expect(new RowViewStore().get("a1")).toBe(SHOW_VIEW);
  });

  it("wakes only the rows whose own view changed, and keeps the objects of the ones that did not", () => {
    const store = new RowViewStore();
    const listener = vi.fn();
    store.subscribe(listener);
    store.replace(new Map([["a1", view("row")], ["s1", view("none")]]));
    expect(listener).toHaveBeenCalledTimes(1);
    const a1 = store.get("a1");

    // The next chunk lays the same rows out: new objects, equal views.
    store.replace(new Map([["a1", { ...view("row") }], ["s1", { ...view("none") }]]));
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.get("a1")).toBe(a1);

    store.replace(new Map([["a1", view("row")], ["s1", view("row")]]));
    expect(listener).toHaveBeenCalledTimes(2);
    expect(store.get("a1")).toBe(a1);
    expect(store.get("s1").draw).toBe("row");
  });

  it("tells the rows when the layout lets go of one, which then draws as it always did", () => {
    const store = new RowViewStore();
    store.replace(new Map([["a1", view("none")]]));
    const listener = vi.fn();
    store.subscribe(listener);
    store.replace(new Map());
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.get("a1")).toBe(SHOW_VIEW);
  });

  it("sees a change in a reply's log, which is the entries themselves", () => {
    const store = new RowViewStore();
    const entries = [entry("e1")];
    const withLog = (list: readonly ProgressEntry[]): RowView => ({ draw: "row", footer: "turn", logs: [{ rowId: "a1", at: 1, entries: list }] });
    store.replace(new Map([["a2", withLog(entries)]]));
    const first = store.get("a2");
    store.replace(new Map([["a2", withLog(entries)]]));
    expect(store.get("a2")).toBe(first);
    store.replace(new Map([["a2", withLog([entry("e1"), entry("e2")])]]));
    expect(store.get("a2")).not.toBe(first);
  });
});

describe("a turn's log", () => {
  it("lists every reply's steps in order, under ids no two replies share", () => {
    const log = joinTurnLog([piece("a1", "step:0", "step:1"), piece("a2", "step:0")], "a2", [entry("step:0")]);
    expect(log.entries.map((e) => e.id)).toEqual(["a1:step:0", "a1:step:1", "a2:step:0"]);
  });

  it("rules a line before each reply's first step, once the log holds more than one reply's", () => {
    const log = joinTurnLog([piece("a1", "s"), piece("a2", "s"), piece("a3")], "a2", [entry("s")]);
    expect([...log.starts.keys()]).toEqual(["a1:s", "a2:s"]);
    expect(log.starts.get("a1:s")?.rowId).toBe("a1");
    expect(joinTurnLog([piece("a1", "s")], "a1", [entry("s")]).starts.size).toBe(0);
  });

  it("takes the reply that draws the footer from its own live steps, where the others have settled", () => {
    const log = joinTurnLog([piece("a1", "s"), piece("a2", "old")], "a2", [entry("live1"), entry("live2")]);
    expect(log.entries.map((e) => e.id)).toEqual(["a1:s", "a2:live1", "a2:live2"]);
  });
});
