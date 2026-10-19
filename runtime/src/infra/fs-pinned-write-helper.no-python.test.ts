import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runPinnedWriteHelper } from "./fs-pinned-write-helper.js";

describe("fs pinned write helper without a system python3", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.runIf(process.platform !== "win32")(
    "refuses the write and names the host fix, rather than running python3 off PATH (#14 round 4)",
    async () => {
      // No candidate is executable: the first resolution in this fresh module fails.
      vi.spyOn(fs, "accessSync").mockImplementation(() => {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      });
      await expect(
        runPinnedWriteHelper({
          rootPath: "/nonexistent-root",
          relativeParentPath: "",
          basename: "note.txt",
          mkdir: false,
          mode: 0o600,
          input: { kind: "buffer", data: "x" },
        }),
      ).rejects.toThrow(/pinned write helper refused: no system python3.*PLAYER_ONE_PINNED_WRITE_PYTHON/);
    },
  );
});
