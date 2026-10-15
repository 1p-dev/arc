import { expect, it } from "vitest";
import { b } from "../src/b.mjs";

it("imports b, which imports c", () => {
  expect(b).toBe(4);
});
