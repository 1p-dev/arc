import { expect, it } from "vitest";
import { a } from "../src/a.mjs";

it("imports a", () => {
  expect(a).toBe(1);
});
