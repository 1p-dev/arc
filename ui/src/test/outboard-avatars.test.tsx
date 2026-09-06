/** @vitest-environment jsdom */

import { describe, expect, it } from "vitest";
import {
  OUTBOARD_AVATAR_MIN_VIEWPORT_PX,
  hasOutboardAvatarRoom,
} from "@/components/assistant-ui/thread/contexts";

// The outboard avatars sit 44 px outside a reading column of at most 720 px.
// Below 808 px of viewport the operator avatar runs past the viewport's right
// edge and the thread grows a horizontal scrollbar (the sidebar open on a
// laptop, 2026-09-06); the cards then use their in-row header instead.
describe("hasOutboardAvatarRoom", () => {
  it("needs the column plus both avatars, with a little margin for the pop-in", () => {
    expect(OUTBOARD_AVATAR_MIN_VIEWPORT_PX).toBeGreaterThanOrEqual(720 + 2 * 44);
    expect(hasOutboardAvatarRoom(OUTBOARD_AVATAR_MIN_VIEWPORT_PX)).toBe(true);
    expect(hasOutboardAvatarRoom(OUTBOARD_AVATAR_MIN_VIEWPORT_PX - 1)).toBe(false);
    // The width the bar was reported at, with the sidebar open.
    expect(hasOutboardAvatarRoom(569)).toBe(false);
    expect(hasOutboardAvatarRoom(1216)).toBe(true);
  });
});
