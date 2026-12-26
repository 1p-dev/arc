import { describe, expect, it } from "vitest";
import { trackBrowserStop, waitForBrowserStop } from "./browser-stops.js";

function pendingStop() {
  let finish!: () => void;
  let fail!: (err: Error) => void;
  const done = new Promise<void>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  return { stop: () => done, finish, fail };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("waiting for a browser's stop", () => {
  it("does not wait when nothing is stopping, or when another browser is", async () => {
    const other = pendingStop();
    const stopping = trackBrowserStop("other", other.stop);
    await waitForBrowserStop("mine");
    other.finish();
    await stopping;
  });

  it("waits for every stop under way, whichever ends first", async () => {
    const first = pendingStop();
    const second = pendingStop();
    void trackBrowserStop("mine", first.stop);
    void trackBrowserStop("mine", second.stop);
    let waited = false;
    void waitForBrowserStop("mine").then(() => {
      waited = true;
    });

    second.finish();
    await settle();
    expect(waited).toBe(false);

    first.finish();
    await settle();
    expect(waited).toBe(true);
  });

  it("goes on after a failed stop, whose own caller gets the error", async () => {
    const failing = pendingStop();
    const stopping = trackBrowserStop("mine", failing.stop);
    const waiting = waitForBrowserStop("mine");
    failing.fail(new Error("still alive"));
    await expect(stopping).rejects.toThrow("still alive");
    await expect(waiting).resolves.toBeUndefined();
  });
});
