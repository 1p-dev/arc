/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeBrowser, openBrowser } from "./browser-windows.test-helpers";
import { updateDraft } from "@/components/ui-cards/host/draft";
import { holdItemWindow, onItemWindowMessage, RELOAD_MS, watchItemWindows, type ItemWindowWatch, type ShownWindow } from "./item-windows";
import { defaultConfig, saveConfig } from "@/gateway/settings";
import { itemWindowHref } from "@/lib/item-window-routes";
import { claimItemWindowHold, holdItemWindowEarly } from "./item-window-hold";
import { shareTyping } from "./typing-in-window";

/** The chat page's knowledge of its items' windows, over stand-ins for the browser's locks and its channel. */
const CHAT = "agent:main:aa:market";
const LIST: ShownWindow = { key: "todo:", from: "call-2" };

const watches: ItemWindowWatch[] = [];
/** A chat page, and the windows it was last told of. */
function chatPage(chat = CHAT) {
  let known: ReadonlyMap<string, ShownWindow> = new Map();
  const typed = vi.fn<(key: string, kept: unknown) => void>();
  const watch = watchItemWindows(chat, (windows) => (known = windows), typed);
  watches.push(watch);
  return { watch, typed, shown: () => [...known.values()] };
}
/** An item's window: `close` is what the browser does as it closes, crashes or reloads. */
async function itemWindow(shown = LIST, chat = CHAT) {
  const until = new AbortController();
  const mine = holdItemWindow({ chat, ...shown }, until.signal);
  await vi.advanceTimersByTimeAsync(0);
  return { mine, close: () => until.abort() };
}
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  openBrowser();
});
afterEach(() => {
  for (const watch of watches.splice(0)) watch.stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  closeBrowser();
  sessionStorage.clear();
});

describe("an item's window, as the chat knows it", () => {
  it("is known to the chat's open pages and to one opened later, with the call its line stands at, and to no other chat", async () => {
    const before = chatPage();
    const other = chatPage("agent:main:aa:other");
    await itemWindow();
    const later = chatPage();
    await wait(0);
    expect(before.shown()).toEqual([LIST]);
    expect(later.shown()).toEqual([LIST]);
    expect(other.shown()).toEqual([]);
  });

  it("is unknown to another browser or device, which draws the item in the chat", async () => {
    await itemWindow();
    openBrowser();
    const elsewhere = chatPage();
    await wait(RELOAD_MS * 5);
    expect(elsewhere.shown()).toEqual([]);
  });

  it("gives the item back a moment after it closed or crashed", async () => {
    const { shown } = chatPage();
    const { close } = await itemWindow();
    close();
    await wait(RELOAD_MS - 1);
    expect(shown()).toEqual([LIST]);
    await wait(1);
    expect(shown()).toEqual([]);
  });

  it("keeps the item through a reload, which no waiting chat page stands in the way of", async () => {
    const pages = [chatPage(), chatPage()];
    const { close } = await itemWindow();
    close();
    await wait(RELOAD_MS / 2);
    const again = await itemWindow();
    expect(await again.mine).toBe(true);
    await wait(RELOAD_MS * 3);
    for (const { shown } of pages) expect(shown()).toEqual([LIST]);
    // And it is still followed.
    again.close();
    await wait(RELOAD_MS);
    for (const { shown } of pages) expect(shown()).toEqual([]);
  });

  it("is one: a second window of the item is told that another has it, and one of another item is not", async () => {
    await itemWindow();
    const second = await itemWindow();
    await wait(RELOAD_MS);
    expect(await second.mine).toBe(false);
    expect(await (await itemWindow({ key: "card:ui_a" })).mine).toBe(true);
  });

  it("is over at once when the item is brought back, on every page of the chat, though the window is still closing", async () => {
    const here = chatPage();
    const there = chatPage();
    const { close } = await itemWindow();
    here.watch.bringBack(LIST.key);
    expect(here.shown()).toEqual([]);
    await wait(0);
    expect(there.shown()).toEqual([]);
    close();
    await wait(RELOAD_MS * 2);
    expect(here.shown()).toEqual([]);
    // A new window of it counts again.
    await itemWindow();
    await wait(0);
    expect(here.shown()).toEqual([LIST]);
  });

  it.each([
    ["the lock is freed first, the word comes after", (window: { close: () => void }, back: () => void) => { window.close(); return back; }],
    ["the word comes first", (window: { close: () => void }, back: () => void) => { back(); return window.close; }],
  ])("leaves nothing behind when it is brought back as it closes, whichever is heard first: %s", async (_what, first) => {
    const { watch, shown } = chatPage();
    const second = first(await itemWindow(), () => watch.bringBack(LIST.key));
    await wait(RELOAD_MS / 2);
    second();
    expect(shown()).toEqual([]);
    // Opened again within the same second, and later: each time it counts, until it goes.
    for (const pause of [0, RELOAD_MS * 3]) {
      await wait(pause);
      const again = await itemWindow();
      await wait(RELOAD_MS);
      expect(shown()).toEqual([LIST]);
      again.close();
      await wait(RELOAD_MS);
      expect(shown()).toEqual([]);
    }
  });

  it("keeps the item through a slow reload on the page that opened it, which sees that the window is still there", async () => {
    const { watch, shown } = chatPage();
    const opened = { closed: false, close: vi.fn() };
    watch.opened(LIST, opened as unknown as Window);
    const before = await itemWindow();
    before.close();
    await wait(RELOAD_MS * 6);
    expect(shown()).toEqual([LIST]);
    const after = await itemWindow();
    await wait(RELOAD_MS * 6);
    expect(shown()).toEqual([LIST]);

    // Closed for good: back a moment later. Brought back while it loads again: closed by its handle.
    opened.closed = true;
    after.close();
    await wait(RELOAD_MS);
    expect(shown()).toEqual([]);
    const third = { closed: false, close: vi.fn() };
    watch.opened(LIST, third as unknown as Window);
    (await itemWindow()).close();
    await wait(RELOAD_MS * 3);
    watch.bringBack(LIST.key);
    expect(third.close).toHaveBeenCalledTimes(1);
    expect(shown()).toEqual([]);
  });

  it("counts from the press that opened it, and no longer once it was closed before its page had started", async () => {
    const { watch, shown } = chatPage();
    const opened = { closed: false, close: vi.fn() };
    watch.opened(LIST, opened as unknown as Window);
    expect(shown()).toEqual([LIST]);
    await wait(RELOAD_MS * 3);
    expect(shown()).toEqual([LIST]);
    opened.closed = true;
    await wait(RELOAD_MS);
    expect(shown()).toEqual([]);
  });

  it("closes the window this page opened when its item is brought back before the window's page has started", async () => {
    const { watch, shown } = chatPage();
    const opened = { closed: false, close: vi.fn() };
    watch.opened(LIST, opened as unknown as Window);
    watch.bringBack(LIST.key);
    expect(opened.close).toHaveBeenCalledTimes(1);
    expect(shown()).toEqual([]);
  });
});

describe("what is typed into a card in its window", () => {
  const CARD: ShownWindow = { key: "card:ui_a" };
  const type = (words: string) => updateDraft("ui_a", 1, (draft) => ({ ...draft, values: { "/stall": words } }));
  const kept = (words: string) => ({ "uc-draft:ui_a:1": JSON.stringify({ values: { "/stall": words }, steps: {} }) });

  it("reaches the chat's pages with each change, and a page opened later as it finds the window", async () => {
    const { typed } = chatPage();
    await itemWindow(CARD);
    const stop = shareTyping({ chat: CHAT, key: CARD.key, uiId: "ui_a" });
    type("The");
    type("The corner");
    // The same again is no change.
    type("The corner");
    await wait(0);
    expect(typed.mock.calls).toEqual([[CARD.key, kept("The")], [CARD.key, kept("The corner")]]);

    const later = chatPage();
    await wait(0);
    expect(later.typed).toHaveBeenCalledWith(CARD.key, kept("The corner"));
    stop();
  });

  it("is not taken any more once the card is back in the chat, where what is typed is the newer", async () => {
    const { watch, typed } = chatPage();
    await itemWindow(CARD);
    const stop = shareTyping({ chat: CHAT, key: CARD.key, uiId: "ui_a" });
    watch.bringBack(CARD.key);
    type("Too late");
    await wait(0);
    expect(typed).not.toHaveBeenCalled();
    stop();
  });

  it("is the card's own alone: nothing else in the window's storage goes along", async () => {
    sessionStorage.setItem("uc-draft:ui_other:1", "another card's");
    sessionStorage.setItem("something-else", "x");
    const messages: unknown[] = [];
    const off = onItemWindowMessage(CHAT, (message) => messages.push(message));
    const stop = shareTyping({ chat: CHAT, key: CARD.key, uiId: "ui_a" });
    type("The corner");
    await wait(0);
    expect(messages).toEqual([{ type: "typed", chat: CHAT, key: CARD.key, kept: kept("The corner") }]);
    stop();
    off();
  });
});

describe("the hold a window takes as its page starts", () => {
  const at = { item: { kind: "todo" as const }, chat: CHAT, from: "call-2" };
  const { pathname, search } = new URL(itemWindowHref(at), "https://arc.example");

  beforeEach(() => saveConfig({ ...defaultConfig, url: "wss://arc.example/ws", sidecarToken: "session-1" })); // secret-scan-ok: a test value
  afterEach(() => localStorage.clear());

  it("is not taken while nobody is signed in", async () => {
    saveConfig({ ...defaultConfig });
    const { shown } = chatPage();
    holdItemWindowEarly({ pathname, search });
    await wait(0);
    expect(shown()).toEqual([]);
  });

  it("counts before the page has drawn, and is the page's own once it has", async () => {
    const { shown } = chatPage();
    holdItemWindowEarly({ pathname, search });
    await wait(0);
    expect(shown()).toEqual([LIST]);
    const hold = claimItemWindowHold(at);
    expect(await hold.mine).toBe(true);
    hold.release();
    await wait(RELOAD_MS);
    expect(shown()).toEqual([]);
  });

  it("knows that the item was brought back before the page had drawn", async () => {
    const { watch } = chatPage();
    holdItemWindowEarly({ pathname, search });
    await wait(0);
    watch.bringBack(LIST.key);
    await wait(0);
    const cameBack = vi.fn();
    const hold = claimItemWindowHold(at);
    hold.onComeBack(cameBack);
    expect(cameBack).toHaveBeenCalledTimes(1);
    hold.release();
  });

  it("is taken on no other page", async () => {
    const { shown } = chatPage();
    holdItemWindowEarly({ pathname: "/chat/agent/main/aa/market", search });
    await wait(0);
    expect(shown()).toEqual([]);
  });
});
