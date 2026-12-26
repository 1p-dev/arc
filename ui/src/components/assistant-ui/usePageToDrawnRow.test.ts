/** @vitest-environment jsdom */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PAGE_RETRY_FIRST_MS, PAGE_RETRY_LAST_MS, usePageToDrawnRow } from "./usePageToDrawnRow";

type Props = Parameters<typeof usePageToDrawnRow>[0];

const mount = (props: Props) =>
  renderHook((next: Props) => usePageToDrawnRow(next), { initialProps: props });
const pass = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

describe("usePageToDrawnRow", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("asks for nothing while something draws", async () => {
    const loadOlder = vi.fn(async () => true);
    mount({ needed: false, loadedRows: 10, loadOlder });
    await pass(PAGE_RETRY_LAST_MS);
    expect(loadOlder).not.toHaveBeenCalled();
  });

  it("asks for the next page as each one lands, and stops once a row draws", async () => {
    const loadOlder = vi.fn(async () => true);
    const view = mount({ needed: true, loadedRows: 175, loadOlder });
    await pass(0);
    expect(loadOlder).toHaveBeenCalledTimes(1);
    view.rerender({ needed: true, loadedRows: 275, loadOlder });
    await pass(0);
    expect(loadOlder).toHaveBeenCalledTimes(2);
    view.rerender({ needed: false, loadedRows: 375, loadOlder });
    await pass(PAGE_RETRY_LAST_MS);
    expect(loadOlder).toHaveBeenCalledTimes(2);
  });

  it("waits longer each time a page brings nothing, and never asks in a tight loop", async () => {
    const loadOlder = vi.fn(async () => false);
    mount({ needed: true, loadedRows: 175, loadOlder });
    await pass(PAGE_RETRY_FIRST_MS - 1);
    expect(loadOlder).toHaveBeenCalledTimes(1);
    await pass(1);
    expect(loadOlder).toHaveBeenCalledTimes(2);
    await pass(PAGE_RETRY_FIRST_MS * 2 - 1);
    expect(loadOlder).toHaveBeenCalledTimes(2);
    await pass(1);
    expect(loadOlder).toHaveBeenCalledTimes(3);
  });

  it("takes a request that throws as a page that brought nothing", async () => {
    const loadOlder = vi.fn(async (): Promise<boolean> => {
      throw new Error("not connected");
    });
    mount({ needed: true, loadedRows: 175, loadOlder });
    await pass(PAGE_RETRY_FIRST_MS);
    expect(loadOlder).toHaveBeenCalledTimes(2);
  });

  it("asks no more once the chat is closed", async () => {
    const loadOlder = vi.fn(async () => false);
    const view = mount({ needed: true, loadedRows: 175, loadOlder });
    await pass(0);
    view.unmount();
    await pass(PAGE_RETRY_LAST_MS * 2);
    expect(loadOlder).toHaveBeenCalledTimes(1);
  });
});
