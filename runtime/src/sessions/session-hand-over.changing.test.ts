import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";

// A pin refused because the file was changing says so, and says what to do:
// not the words for a link or a protected file (roll 103).

const loadMock = vi.hoisted(() => vi.fn());
vi.mock("./pinned-file-read.js", () => ({ loadPinnedFiles: loadMock }));
vi.mock("./pinned-files-root.js", () => ({
  resolvePinnedFilesRoot: () => ({ ok: true, root: "/ws" }),
}));

const { checkPinnedFiles } = await import("./session-hand-over.js");

describe("checkPinnedFiles: a file that was changing as it was read", () => {
  it("is refused with its own words, naming it", async () => {
    loadMock.mockResolvedValue([{ pin: "choir-arc/ARC.md", ok: false, failure: "changing" }]);

    expect(
      await checkPinnedFiles({ cfg: {} as PlayerOneConfig, sessionKey: "agent:main:main", pins: ["choir-arc/ARC.md"] }),
    ).toEqual({
      ok: false,
      message: '"choir-arc/ARC.md" changed while it was being read: try again when nothing is writing it.',
    });
  });

  it("is not told as a link or a protected file", async () => {
    loadMock.mockResolvedValue([{ pin: "a.md", ok: false, failure: "changing" }]);
    const checked = await checkPinnedFiles({
      cfg: {} as PlayerOneConfig,
      sessionKey: "agent:main:main",
      pins: ["a.md"],
    });

    expect(!checked.ok && checked.message).not.toContain("link");
  });
});
