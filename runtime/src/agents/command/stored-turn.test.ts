import { describe, expect, it, vi } from "vitest";
import { checksInOrder } from "./stored-turn.js";

describe("checksInOrder", () => {
  it("waits for each check, and starts none after one that fails", async () => {
    const later = vi.fn();
    const reset = async () => {
      await Promise.resolve();
      throw new Error("the chat was reset");
    };
    await expect(checksInOrder(reset, later)?.()).rejects.toThrow("the chat was reset");
    expect(later).not.toHaveBeenCalled();
    await checksInOrder(async () => undefined, later)?.();
    expect(later).toHaveBeenCalledTimes(1);
  });

  it("is the one check there is, or none", () => {
    const only = vi.fn();
    expect(checksInOrder(undefined, only)).toBe(only);
    expect(checksInOrder(undefined, undefined)).toBeUndefined();
  });
});
