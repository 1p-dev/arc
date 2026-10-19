import fs from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { buildSkillScanCommand } from "./pack-source.js";

describe("buildSkillScanCommand", () => {
  it("has no scan command without a system python3, so the gate refuses rather than run python3 off PATH (#14 round 4)", () => {
    vi.spyOn(fs, "accessSync").mockImplementation(() => {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    });
    try {
      expect(buildSkillScanCommand("/skills/scan_skill.py", "/work/skills")).toBeUndefined();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("runs the scanner in isolated mode, never a bare name off PATH (#14)", () => {
    const scan = buildSkillScanCommand("/skills/scan_skill.py", "/work/skills");
    if (!scan) {
      return; // no system python3 on this machine: covered by the case above
    }
    const { command, args } = scan;
    // -I makes Python ignore PYTHONPATH, so a sitecustomize on the group-writable
    // tools tree does not load inside the gateway's interpreter.
    expect(args).toEqual(["-I", "/skills/scan_skill.py", "/work/skills"]);
    // The interpreter is a fixed absolute path when one exists (the container
    // has /usr/bin/python3), never the bare "python3" PATH would resolve in the
    // tools tree. The bare fallback is reached only when no system python exists.
    const hasSystemPython = ["/usr/bin/python3", "/opt/homebrew/bin/python3", "/usr/local/bin/python3"].some((p) => {
      try {
        fs.accessSync(p, fs.constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
    if (hasSystemPython) {
      expect(command.startsWith("/")).toBe(true);
    }
  });
});
