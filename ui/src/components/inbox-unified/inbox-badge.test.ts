import { describe, expect, it } from "vitest";
import { inboxBadgeOf } from "./inbox-badge";

const rows = (unread: number, read: number) => [
  ...Array.from({ length: unread }, () => ({ unread: true })),
  ...Array.from({ length: read }, () => ({ unread: false })),
];

describe("inboxBadgeOf", () => {
  it("counts the unread ones in red while there are any, and says both numbers", () => {
    expect(inboxBadgeOf(rows(2, 3))).toEqual({ tone: "unread", text: "2", words: "2 unread, 5 waiting for you" });
  });

  it("counts what waits in the regular colour once all of it is read", () => {
    expect(inboxBadgeOf(rows(0, 10))).toEqual({ tone: "waiting", text: "9+", words: "10 waiting for you" });
    expect(inboxBadgeOf([{}])).toEqual({ tone: "waiting", text: "1", words: "1 waiting for you" });
  });

  it("is nothing with nothing waiting", () => {
    expect(inboxBadgeOf([])).toBeNull();
  });

  it("says 9+ above nine in both colours, and the full number in words", () => {
    expect(inboxBadgeOf(rows(9, 0))?.text).toBe("9");
    expect(inboxBadgeOf(rows(0, 9))?.text).toBe("9");
    expect(inboxBadgeOf(rows(10, 2))).toEqual({ tone: "unread", text: "9+", words: "10 unread, 12 waiting for you" });
  });
});
