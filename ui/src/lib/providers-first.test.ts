import { describe, expect, it } from "vitest";
import { providersFirst } from "./providers-first";

/**
 * The status corner's ordering rule (private-repo/1p/plans/ui-shell/ B74): provider items
 * first, whatever order they arrive in, and every other item in the order it
 * arrived in.
 */
type Item = { id: string; provider: boolean };

const isProvider = (item: Item) => item.provider;

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [items.slice()];
  return items.flatMap((item, index) =>
    permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]),
  );
}

const ITEMS: Item[] = [
  { id: "claude", provider: true },
  { id: "chatgpt", provider: true },
  { id: "running", provider: false },
  { id: "resources", provider: false },
  { id: "jobs", provider: false },
];

describe("providersFirst", () => {
  it("puts the provider items first in every arrival order, keeping each group's own order", () => {
    for (const arrival of permutations(ITEMS)) {
      const ordered = providersFirst(arrival, isProvider);
      const label = arrival.map((item) => item.id).join(",");
      expect(ordered.map((item) => item.id), label).toEqual([
        ...arrival.filter(isProvider).map((item) => item.id),
        ...arrival.filter((item) => !isProvider(item)).map((item) => item.id),
      ]);
      // Nothing is dropped or doubled.
      expect(ordered, label).toHaveLength(arrival.length);
      expect(new Set(ordered), label).toEqual(new Set(arrival));
    }
  });

  it("leaves a list with no provider item exactly as it came", () => {
    const rest = ITEMS.filter((item) => !item.provider).reverse();
    expect(providersFirst(rest, isProvider)).toEqual(rest);
  });

  it("leaves a list of provider items alone, and an empty list empty", () => {
    const providers = ITEMS.filter(isProvider).reverse();
    expect(providersFirst(providers, isProvider)).toEqual(providers);
    expect(providersFirst([], isProvider)).toEqual([]);
  });

  it("returns a new array and leaves the input untouched", () => {
    const input = [ITEMS[2], ITEMS[0], ITEMS[3]];
    const before = input.slice();
    const ordered = providersFirst(input, isProvider);
    expect(ordered).not.toBe(input);
    expect(input).toEqual(before);
    expect(ordered.map((item) => item.id)).toEqual(["claude", "running", "resources"]);
  });
});
