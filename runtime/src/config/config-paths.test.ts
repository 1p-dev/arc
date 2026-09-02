import { describe, expect, it } from "vitest";
import { unsetConfigValueAtPath } from "./config-paths.js";

/**
 * The unset rule, in the one place that owns it (#555). The CLI, the chat
 * `/config unset` directive and runtime overrides all resolve through this
 * function, so these cases are the confirming evidence for all three rather
 * than for one caller.
 */
describe("unsetConfigValueAtPath", () => {
  it("prunes a parent the removal emptied", () => {
    const root: Record<string, unknown> = { logging: { redactSensitive: "off" } };
    expect(unsetConfigValueAtPath(root, ["logging", "redactSensitive"])).toBe(true);
    expect(root).not.toHaveProperty("logging");
  });

  it("prunes every level the removal emptied, not just the innermost", () => {
    const root: Record<string, unknown> = { a: { b: { c: { d: 1 } } } };
    expect(unsetConfigValueAtPath(root, ["a", "b", "c", "d"])).toBe(true);
    expect(root).not.toHaveProperty("a");
  });

  it("stops pruning at the first parent that still has siblings", () => {
    const root: Record<string, unknown> = { a: { keep: 1, b: { c: 2 } } };
    expect(unsetConfigValueAtPath(root, ["a", "b", "c"])).toBe(true);
    expect(root).toEqual({ a: { keep: 1 } });
  });

  it("splices an array element addressed by index", () => {
    const root: Record<string, unknown> = { tools: { alsoAllow: ["one", "two", "three"] } };
    expect(unsetConfigValueAtPath(root, ["tools", "alsoAllow", "1"])).toBe(true);
    expect(root).toEqual({ tools: { alsoAllow: ["one", "three"] } });
  });

  it("descends through an array to reach a nested object", () => {
    const root: Record<string, unknown> = { list: [{ keep: 1, drop: 2 }] };
    expect(unsetConfigValueAtPath(root, ["list", "0", "drop"])).toBe(true);
    expect(root).toEqual({ list: [{ keep: 1 }] });
  });

  /**
   * An emptied array stays. Splicing the last element out of a list is not the
   * same statement as never having had the list, and removing it would make
   * `unset` delete a key the operator never named.
   */
  it("leaves an emptied array in place", () => {
    const root: Record<string, unknown> = { tools: { alsoAllow: ["only"] } };
    expect(unsetConfigValueAtPath(root, ["tools", "alsoAllow", "0"])).toBe(true);
    expect(root).toEqual({ tools: { alsoAllow: [] } });
  });

  it("refuses an out-of-range index and changes nothing", () => {
    const root: Record<string, unknown> = { tools: { alsoAllow: ["one"] } };
    expect(unsetConfigValueAtPath(root, ["tools", "alsoAllow", "5"])).toBe(false);
    expect(root).toEqual({ tools: { alsoAllow: ["one"] } });
  });

  it("refuses a non-numeric segment into an array and changes nothing", () => {
    const root: Record<string, unknown> = { tools: { alsoAllow: ["one"] } };
    expect(unsetConfigValueAtPath(root, ["tools", "alsoAllow", "first"])).toBe(false);
    expect(root).toEqual({ tools: { alsoAllow: ["one"] } });
  });

  it("refuses a missing leaf and changes nothing", () => {
    const root: Record<string, unknown> = { logging: { level: "debug" } };
    expect(unsetConfigValueAtPath(root, ["logging", "redactSensitive"])).toBe(false);
    expect(root).toEqual({ logging: { level: "debug" } });
  });

  /**
   * A KNOWN LIMITATION, pinned so it is a decision rather than a surprise: a
   * parent that was already `{}` before the paired `set` is pruned too. This
   * function sees only the post-set tree, where "the set created this parent"
   * and "the operator had an empty parent" are identical. Distinguishing them
   * needs the pre-state, which only the caller holds. An empty object and an
   * absent key resolve the same way, so the cost is a cosmetic diff.
   */
  it("also prunes a parent that was already empty before the paired set", () => {
    const root: Record<string, unknown> = { logging: { redactSensitive: "off" } };
    unsetConfigValueAtPath(root, ["logging", "redactSensitive"]);
    expect(root).not.toHaveProperty("logging");
  });
});
