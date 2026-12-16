/**
 * @vitest-environment jsdom
 */
import { describe, expect, it } from "vitest";
import { safeAppPath } from "./safe-app-path";

describe("safeAppPath: path shapes", () => {
  const refused = [
    "//evil.example/x",
    "/\\evil.example",
    "\\\\evil.example",
    "\\/evil.example",
    "javascript:alert(1)",
    "%2F%2Fevil.example",
    " /x",
    "./x",
    "../x",
    "",
    "/ x",
    "/\tx",
    "/\t/evil.example/x",
    "/\\\\evil.example/x",
    "/x\u0000y",
  ];
  for (const path of refused) {
    it(`refuses ${JSON.stringify(path)}`, () => {
      expect(safeAppPath(path)).toBeNull();
    });
  }

  it("refuses what is not a string", () => {
    for (const value of [undefined, null, 1, {}, ["/x"]]) expect(safeAppPath(value)).toBeNull();
  });

  // Encoded segments stay in-app once resolved, so they pass.
  it("lets through in-app paths with encoded or odd segments", () => {
    for (const p of ["/%2F%2Fevil.example", "/%5Cevil.example", "/./x", "/x%20y"]) {
      expect(safeAppPath(p), p).not.toBeNull();
    }
  });
});
