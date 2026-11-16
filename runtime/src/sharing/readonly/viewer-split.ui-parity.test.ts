// The read page's files panel opens at the share of the window the app's own
// tabs open at beside a chat, between the same bounds (Frank, 2026-11-16: "the
// same as we have on the real site"). The two live in two packages with no
// import path between them, so this pins the read page's copy to the app's.
// The UI module is loaded by a computed path so the runtime's type-check never
// follows it out of the package (TS6059).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { READONLY_VIEWER_SPLIT } from "./types.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiModule = path.resolve(here, "..", "..", "..", "..", "ui", "src", "components", "panels", "panels-split.ts");

describe("the read page's files panel", () => {
  it("opens at the app's share beside a chat, between the app's bounds", async () => {
    const ui = (await import(uiModule)) as { CHAT_SPLIT: { fallback: number } };
    expect(READONLY_VIEWER_SPLIT.fallback).toBe(ui.CHAT_SPLIT.fallback);
    const source = fs.readFileSync(uiModule, "utf8");
    expect(READONLY_VIEWER_SPLIT.min).toBe(Number(/const MIN = (\d+);/.exec(source)?.[1]));
    expect(READONLY_VIEWER_SPLIT.max).toBe(Number(/const MAX = (\d+);/.exec(source)?.[1]));
  });
});
