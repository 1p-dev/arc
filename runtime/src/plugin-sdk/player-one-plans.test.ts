// The plan source seam (A-1201-11): one process-global source, a second registration refused, unregister by handle.
import { afterEach, describe, expect, it } from "vitest";
import { getPlayerOnePlanSource, registerPlayerOnePlanSource, type PlayerOnePlanSource } from "./player-one-plans.js";

const source = (id: string): PlayerOnePlanSource => ({ id, check: async () => ({ status: "none" }) });

describe("player-one-plans seam", () => {
  let release: (() => void) | undefined;
  afterEach(() => {
    release?.();
    release = undefined;
  });

  it("holds no source until one registers, and lets its handle unregister it", () => {
    expect(getPlayerOnePlanSource()).toBeUndefined();
    const cloud = source("player-one-cloud");
    release = registerPlayerOnePlanSource(cloud);
    expect(getPlayerOnePlanSource()).toBe(cloud);
    release();
    expect(getPlayerOnePlanSource()).toBeUndefined();
  });

  it("refuses a second source while one is held, so no plugin can replace the platform's quietly", () => {
    const cloud = source("player-one-cloud");
    release = registerPlayerOnePlanSource(cloud);
    expect(() => registerPlayerOnePlanSource(source("other-plugin"))).toThrow(
      /already registered \(player-one-cloud\)/,
    );
    expect(getPlayerOnePlanSource()).toBe(cloud);
    // A stale handle of another source unregisters nothing.
    const stale = registerPlayerOnePlanSource(cloud);
    expect(getPlayerOnePlanSource()).toBe(cloud);
    expect(stale).toBeTypeOf("function");
  });

  it("refuses a source without an id or a check", () => {
    expect(() => registerPlayerOnePlanSource({ id: "", check: async () => ({ status: "none" }) })).toThrow();
    expect(() => registerPlayerOnePlanSource({ id: "x" } as unknown as PlayerOnePlanSource)).toThrow();
  });

  it("keeps the source on globalThis, so a second module graph sees the same one", () => {
    const cloud = source("player-one-cloud");
    release = registerPlayerOnePlanSource(cloud);
    const state = (globalThis as Record<symbol, { source?: PlayerOnePlanSource }>)[
      Symbol.for("player-one.playerOnePlanSourceState")
    ];
    expect(state?.source).toBe(cloud);
  });
});
