import { expect, it } from "vitest";

it("imports nothing of the package", () => {
  expect(globalThis.__affectedFixtureSetup).toBe(true);
});
