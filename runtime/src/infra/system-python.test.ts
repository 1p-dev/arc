import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PYTHON_ISOLATED_FLAG, resolveSystemPython3 } from "./system-python.js";

describe("resolveSystemPython3", () => {
  const made: string[] = [];
  afterEach(() => {
    for (const dir of made.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function executable(name: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "system-python-"));
    made.push(dir);
    const file = path.join(dir, name);
    fs.writeFileSync(file, "#!/bin/sh\n", { mode: 0o755 });
    return file;
  }

  it("prefers an executable extra candidate over the system paths", () => {
    const extra = executable("python3");
    expect(resolveSystemPython3([extra])).toBe(extra);
  });

  it("skips a non-executable or absent extra candidate", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "system-python-"));
    made.push(dir);
    const notExecutable = path.join(dir, "python3");
    fs.writeFileSync(notExecutable, "", { mode: 0o644 });
    // Falls through to a system path or the bare name; never the unusable candidate.
    expect(resolveSystemPython3([notExecutable, undefined, path.join(dir, "missing")])).not.toBe(notExecutable);
  });

  it("isolated flag is -I", () => {
    expect(PYTHON_ISOLATED_FLAG).toBe("-I");
  });
});
