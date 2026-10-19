import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { buildSkillScanCommand } from "./pack-source.js";

describe("buildSkillScanCommand", () => {
  it("runs the scanner in isolated mode, never a bare name off PATH (#14)", () => {
    const { command, args } = buildSkillScanCommand("/skills/scan_skill.py", "/work/skills");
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
