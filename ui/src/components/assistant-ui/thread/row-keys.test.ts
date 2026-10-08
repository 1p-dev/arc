import { describe, expect, it } from "vitest";
import { assignRowKeys, EMPTY_ROW_KEYS, type RowIdentity, type RowKeyState } from "./row-keys";

const user = (id: string): RowIdentity => ({ id, role: "user" });
const assistant = (id: string): RowIdentity => ({ id, role: "assistant" });
const system = (id: string): RowIdentity => ({ id, role: "system" });

function keysOf(state: RowKeyState): string[] {
  return state.rows.map((row) => row.key);
}

describe("assignRowKeys", () => {
  it("keeps every row's key when the window slides and a turn is appended", () => {
    const first = assignRowKeys(EMPTY_ROW_KEYS, [user("u1"), assistant("a1"), user("u2"), assistant("a2")]);
    // The oldest row leaves the window, the operator's next message and its
    // reply placeholder arrive at the end.
    const next = assignRowKeys(first, [assistant("a1"), user("u2"), assistant("a2"), user("u3"), assistant("__optimistic__x")]);
    expect(keysOf(next).slice(0, 3)).toEqual(keysOf(first).slice(1));
    expect(new Set(keysOf(next)).size).toBe(5);
  });

  it("keeps every row's key when older history is prepended", () => {
    const first = assignRowKeys(EMPTY_ROW_KEYS, [user("u5"), assistant("a5")]);
    const next = assignRowKeys(first, [user("u4"), assistant("a4"), user("u5"), assistant("a5")]);
    expect(keysOf(next).slice(2)).toEqual(keysOf(first));
    expect(keysOf(next).slice(0, 2)).not.toContain(keysOf(first)[0]);
  });

  it("hands a running reply's key on as its id changes in place: placeholder, overlay, durable row", () => {
    const placeholder = assignRowKeys(EMPTY_ROW_KEYS, [user("u1"), assistant("__optimistic__a")]);
    const churned = assignRowKeys(placeholder, [user("u1"), assistant("__optimistic__b")]);
    const streaming = assignRowKeys(churned, [user("u1"), assistant("msg-1")]);
    const durable = assignRowKeys(streaming, [user("u1"), assistant("msg-seq-40")]);
    expect(keysOf(churned)).toEqual(keysOf(placeholder));
    expect(keysOf(streaming)).toEqual(keysOf(placeholder));
    expect(keysOf(durable)).toEqual(keysOf(placeholder));
  });

  it("hands on the first row's key too, for a reply that is the only row", () => {
    const placeholder = assignRowKeys(EMPTY_ROW_KEYS, [assistant("__optimistic__a")]);
    expect(keysOf(assignRowKeys(placeholder, [assistant("__optimistic__b")]))).toEqual(keysOf(placeholder));
  });

  it("never hands on a key across roles, nor from a message still in the list", () => {
    const first = assignRowKeys(EMPTY_ROW_KEYS, [user("u1"), assistant("__optimistic__a")]);
    // A divider lands where the placeholder was: a different component, so a fresh row.
    const divider = assignRowKeys(first, [user("u1"), system("msg-seq-9")]);
    expect(keysOf(divider)[1]).not.toBe(keysOf(first)[1]);
    // A row inserted ahead of one that is still there takes nothing from it.
    const a = assignRowKeys(EMPTY_ROW_KEYS, [user("u1"), assistant("a1")]);
    const inserted = assignRowKeys(a, [user("u1"), assistant("a0"), assistant("a1")]);
    expect(keysOf(inserted)[2]).toBe(keysOf(a)[1]);
    expect(keysOf(inserted)[1]).not.toBe(keysOf(a)[1]);
  });

  it("gives a row with no predecessor in the old list a fresh key, and never reuses one", () => {
    const first = assignRowKeys(EMPTY_ROW_KEYS, [user("u1"), assistant("a1")]);
    const replaced = assignRowKeys(first, [user("x1"), assistant("x2")]);
    // The first row takes the old first slot (same role, the old id gone), the
    // second follows it into the old second slot: the positional behaviour, for
    // a list replaced wholesale (a chat switch remounts the thread anyway).
    expect(keysOf(replaced)).toEqual(keysOf(first));
    const fresh = assignRowKeys(replaced, [assistant("y1")]);
    expect(keysOf(fresh)).toEqual(["row-2"]);
    expect(fresh.next).toBe(3);
  });
});
