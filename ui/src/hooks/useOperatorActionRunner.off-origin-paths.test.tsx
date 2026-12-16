/**
 * @vitest-environment jsdom
 */
import { describe, expect, it } from "vitest";
import { safeAppPath } from "@/lib/safe-app-path";
import { runnableAction } from "./useOperatorActionRunner";

/*
 * Found in review (16 Dec 2026): with the real BrowserRouter (react-router 6.30.1), "/\evil.example/x",
 * "/\\evil.example/x" and "/\t/evil.example/x" reached pushState unchanged and resolved to http://evil.example/x,
 * and the router's push() then fell back to window.location.assign: an open redirect. They are refused now, and what
 * is let through resolves to this origin.
 */
describe("paths that resolved off-origin through the real router", () => {
  for (const path of ["/\\evil.example/x", "/\\\\evil.example/x", "/\t/evil.example/x"]) {
    it(`${JSON.stringify(path)} is refused`, () => {
      expect(runnableAction({ action: { kind: "open_path", path } })).toBeNull();
      expect(safeAppPath(path)).toBeNull();
    });
  }

  it("what passes resolves to this origin, path, query and hash kept", () => {
    expect(safeAppPath("/admin/vault?request=r1#top")).toBe("/admin/vault?request=r1#top");
    expect(new URL(safeAppPath("/a/../b") as string, window.location.origin).origin).toBe(window.location.origin);
  });
});
