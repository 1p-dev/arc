import { afterEach, describe, expect, it, vi } from "vitest";
import { __testing, withSessionBindingQueue } from "./session-binding-queue.js";

describe("withSessionBindingQueue", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("binds a chat's callers one at a time, in the order they arrived", async () => {
    const order: string[] = [];
    let releaseFirst!: () => void;
    const first = withSessionBindingQueue("chat-order", async () => {
      order.push("first:start");
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      order.push("first:end");
    });
    const second = withSessionBindingQueue("chat-order", async () => {
      order.push("second");
    });

    await vi.waitFor(() => {
      expect(order).toEqual(["first:start"]);
    });
    releaseFirst();
    await Promise.all([first, second]);

    expect(order).toEqual(["first:start", "first:end", "second"]);
    expect(__testing.queueDepth()).toBe(0);
  });

  it("lets a waiter go ahead at the ceiling when the caller ahead never releases the chat", async () => {
    vi.useFakeTimers();
    void withSessionBindingQueue("chat-wedged", () => new Promise<void>(() => {}));
    let secondRan = false;
    const second = withSessionBindingQueue("chat-wedged", async () => {
      secondRan = true;
      return "bound";
    });

    await vi.advanceTimersByTimeAsync(__testing.SESSION_BINDING_WAIT_CEILING_MS - 1);
    expect(secondRan).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    await expect(second).resolves.toBe("bound");
    expect(secondRan).toBe(true);
  });
});
