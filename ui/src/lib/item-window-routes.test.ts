import { describe, expect, it } from "vitest";
import { isItemWindowPath, itemWindowHref, readItemWindowAddress, type ItemWindowAddress } from "./item-window-routes";

const CHAT = "agent:main:aa:market";
const read = (href: string) => {
  const { pathname, search } = new URL(href, "https://arc.example");
  return readItemWindowAddress(pathname, search);
};

describe("the address of an item's window", () => {
  it.each<[string, ItemWindowAddress]>([
    ["a card", { item: { kind: "card", uiId: "ui_market" }, chat: CHAT }],
    ["the chat's unnamed list", { item: { kind: "todo" }, chat: CHAT, from: "call-2" }],
    ["a named list, whatever its name", { item: { kind: "todo", list: "Stall & van / 100%?" }, chat: CHAT, from: "call|item" }],
  ])("names %s and reads back as it was", (_what, at) => {
    const href = itemWindowHref(at);
    expect(isItemWindowPath(new URL(href, "https://arc.example").pathname)).toBe(true);
    expect(read(href)).toEqual(at);
  });

  it("is as the plan has it", () => {
    expect(itemWindowHref({ item: { kind: "card", uiId: "ui_market" }, chat: "agent:a" })).toBe("/items/window/card/ui_market?chat=agent%3Aa");
    expect(itemWindowHref({ item: { kind: "todo", list: "Van" }, chat: "agent:a" })).toBe("/items/window/todo?chat=agent%3Aa&list=Van");
  });

  it("leaves out a call's id that the runtime would refuse", () => {
    for (const from of ["", "  ", "a\nb", "x".repeat(201)]) {
      expect(read(`/items/window/todo?${new URLSearchParams({ chat: CHAT, from })}`), JSON.stringify(from)).toEqual({ item: { kind: "todo" }, chat: CHAT });
    }
  });

  it("names nothing without its chat, or when it is not one", () => {
    for (const href of [
      "/items/window/card/ui_market",
      `/items/window/card/market?chat=${CHAT}`,
      `/items/window/card?chat=${CHAT}`,
      `/items/window/card/ui_a/more?chat=${CHAT}`,
      `/items/window/card/ui_%E0%A4%A?chat=${CHAT}`,
      `/items/window/todo/more?chat=${CHAT}`,
      `/items/window/file?chat=${CHAT}`,
      `/items/windows/todo?chat=${CHAT}`,
      "/items/window/todo?chat=main",
      "/items/window/todo?chat=agent:",
    ]) {
      expect(read(href), href).toBeNull();
    }
  });
});
