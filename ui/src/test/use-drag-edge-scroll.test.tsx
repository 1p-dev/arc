/** @vitest-environment jsdom */

import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EDGE_BAND_PX, edgeScrollSpeed, useDragEdgeScroll } from "@/components/sidebar/recent-chats/useDragEdgeScroll";

// jsdom lays nothing out: the list's box is stood in for, and the page's frames are a queue the test runs.
const BOX = { top: 100, bottom: 500, left: 0, right: 272 };
const FRAME_MS = 16;

let list: HTMLDivElement;
let frames: Map<number, FrameRequestCallback>;
let nextFrame: number;
let clock: number;

function stubFrames() {
  frames = new Map();
  nextFrame = 1;
  clock = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    const id = nextFrame++;
    frames.set(id, callback);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    frames.delete(id);
  });
}

/** Run every frame the page has asked for, `count` times, `FRAME_MS` apart. */
function runFrames(count: number) {
  for (let i = 0; i < count; i += 1) {
    clock += FRAME_MS;
    const due = [...frames.values()];
    frames.clear();
    due.forEach((callback) => callback(clock));
  }
}

function dragOver(clientY: number, clientX = 50): MouseEvent {
  const event = new MouseEvent("dragover", { clientX, clientY, bubbles: true, cancelable: true });
  list.dispatchEvent(event);
  return event;
}

function mount(active = true) {
  const scrollRef = { current: list as HTMLElement | null };
  return renderHook(({ on }) => useDragEdgeScroll(scrollRef, on), { initialProps: { on: active } });
}

beforeEach(() => {
  stubFrames();
  list = document.createElement("div");
  list.getBoundingClientRect = () => ({ ...BOX, x: BOX.left, y: BOX.top, width: BOX.right - BOX.left, height: BOX.bottom - BOX.top, toJSON: () => ({}) });
  list.scrollTop = 1000;
  document.body.append(list);
});

afterEach(() => {
  list.remove();
  vi.unstubAllGlobals();
});

describe("useDragEdgeScroll: the sidebar list follows a dragged chat to its edges", () => {
  it("scrolls up at the speed edgeScrollSpeed gives while the pointer is in the top band", () => {
    mount();
    dragOver(BOX.top + 3);
    // The first frame only starts the clock; nothing has elapsed to scroll by.
    runFrames(1);
    expect(list.scrollTop).toBe(1000);
    runFrames(10);
    const expected = (-edgeScrollSpeed(BOX.top + 3, BOX) * 10 * FRAME_MS) / 1000;
    expect(1000 - list.scrollTop).toBeGreaterThanOrEqual(Math.floor(expected));
    expect(1000 - list.scrollTop).toBeLessThanOrEqual(Math.ceil(expected));
  });

  it("scrolls down in the bottom band", () => {
    mount();
    dragOver(BOX.bottom - 3);
    runFrames(11);
    expect(list.scrollTop).toBeGreaterThan(1000);
  });

  it("goes faster nearer the edge", () => {
    mount();
    dragOver(BOX.bottom - 30);
    runFrames(21);
    const shallow = list.scrollTop - 1000;
    list.scrollTop = 1000;
    dragOver(BOX.bottom - 3);
    runFrames(21);
    expect(list.scrollTop - 1000).toBeGreaterThan(shallow * 3);
  });

  it("keeps scrolling for as long as the pointer stays, with no further dragover", () => {
    mount();
    dragOver(BOX.bottom - 3);
    runFrames(5);
    const early = list.scrollTop;
    runFrames(30);
    expect(list.scrollTop).toBeGreaterThan(early);
    expect(frames.size).toBe(1);
  });

  it("moves a list whose pointer sits in the outer band, where a frame's share is under a pixel", () => {
    mount();
    // 36 px in: about 30 px a second, half a pixel a frame, which a whole-pixel scrollTop would round away.
    dragOver(BOX.top + 36);
    runFrames(61);
    expect(1000 - list.scrollTop).toBeGreaterThanOrEqual(25);
    expect(1000 - list.scrollTop).toBeLessThanOrEqual(35);
  });

  it("caps what one long frame scrolls, as when a throttled tab comes back", () => {
    mount();
    dragOver(BOX.bottom);
    runFrames(1);
    clock += 10_000;
    const [callback] = [...frames.values()];
    frames.clear();
    callback(clock);
    const perFrame = list.scrollTop - 1000;
    expect(perFrame).toBeGreaterThan(0);
    expect(perFrame).toBeLessThanOrEqual(Math.ceil((edgeScrollSpeed(BOX.bottom, BOX) * 64) / 1000));
  });

  it("stops when the pointer leaves the band, and schedules no frame", () => {
    mount();
    dragOver(BOX.bottom - 3);
    runFrames(5);
    dragOver(300);
    const stopped = list.scrollTop;
    expect(frames.size).toBe(0);
    runFrames(10);
    expect(list.scrollTop).toBe(stopped);
  });

  it("stops on dragend", () => {
    mount();
    dragOver(BOX.bottom - 3);
    runFrames(5);
    list.dispatchEvent(new Event("dragend", { bubbles: true }));
    const stopped = list.scrollTop;
    expect(frames.size).toBe(0);
    runFrames(10);
    expect(list.scrollTop).toBe(stopped);
  });

  it("stops on drop, even when the drop target stops the event from bubbling", () => {
    mount();
    const target = document.createElement("div");
    target.addEventListener("drop", (event) => event.stopPropagation());
    list.append(target);
    dragOver(BOX.top + 3);
    runFrames(5);
    target.dispatchEvent(new Event("drop", { bubbles: true }));
    expect(frames.size).toBe(0);
    const stopped = list.scrollTop;
    runFrames(10);
    expect(list.scrollTop).toBe(stopped);
  });

  it("starts again when the pointer comes back to a band after it stopped", () => {
    mount();
    dragOver(BOX.bottom - 3);
    runFrames(5);
    dragOver(300);
    const stopped = list.scrollTop;
    dragOver(BOX.bottom - 3);
    runFrames(10);
    expect(list.scrollTop).toBeGreaterThan(stopped);
  });

  it("ignores a pointer beside the list's column, over the page next to the sidebar", () => {
    mount();
    dragOver(BOX.bottom - 3, BOX.right + 40);
    expect(frames.size).toBe(0);
    runFrames(5);
    expect(list.scrollTop).toBe(1000);
  });

  it("scrolls from the pointer over the title row above the list too", () => {
    mount();
    dragOver(BOX.top - 20);
    runFrames(11);
    expect(list.scrollTop).toBeLessThan(1000);
  });

  it("leaves the drop's accept decision to the drop target", () => {
    mount();
    expect(dragOver(BOX.bottom - 3).defaultPrevented).toBe(false);
    expect(dragOver(300).defaultPrevented).toBe(false);
  });

  it("listens to nothing and schedules nothing while no chat is being dragged", () => {
    mount(false);
    dragOver(BOX.bottom - 3);
    expect(frames.size).toBe(0);
    runFrames(5);
    expect(list.scrollTop).toBe(1000);
  });

  it("starts with the drag and cancels its frame when the drag ends", () => {
    const { rerender } = mount(false);
    rerender({ on: true });
    dragOver(BOX.bottom - 3);
    runFrames(5);
    expect(frames.size).toBe(1);

    rerender({ on: false });
    expect(frames.size).toBe(0);
    const stopped = list.scrollTop;
    dragOver(BOX.bottom - 3);
    runFrames(5);
    expect(frames.size).toBe(0);
    expect(list.scrollTop).toBe(stopped);
  });

  it("leaves no frame and no listener behind when the list unmounts mid-drag", () => {
    const { unmount } = mount();
    dragOver(BOX.bottom - 3);
    runFrames(3);
    expect(frames.size).toBe(1);

    unmount();
    expect(frames.size).toBe(0);
    const stopped = list.scrollTop;
    dragOver(BOX.bottom - 3);
    expect(frames.size).toBe(0);
    runFrames(5);
    expect(list.scrollTop).toBe(stopped);
  });

  it("does nothing while the list has no element yet", () => {
    const scrollRef = { current: null as HTMLElement | null };
    renderHook(() => useDragEdgeScroll(scrollRef, true));
    dragOver(BOX.bottom - 3);
    expect(frames.size).toBe(0);
  });

  it("uses the same band the speed function does", () => {
    mount();
    dragOver(BOX.bottom - EDGE_BAND_PX);
    expect(frames.size).toBe(0);
    dragOver(BOX.bottom - EDGE_BAND_PX + 1);
    expect(frames.size).toBe(1);
  });
});
