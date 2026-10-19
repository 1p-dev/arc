import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const logged = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock("../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ warn: logged.warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const {
  PYTHON_ISOLATED_FLAG,
  SYSTEM_PYTHON_UNAVAILABLE_EVENT,
  __testing,
  reportSystemPythonUnavailable,
  resolveSystemPython3,
} = await import("./system-python.js");

describe("resolveSystemPython3", () => {
  const made: string[] = [];
  beforeEach(() => {
    logged.warn.mockClear();
    __testing.resetReported();
  });
  afterEach(() => {
    vi.restoreAllMocks();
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

  it("returns a fixed system path, never a bare name", () => {
    const resolved = resolveSystemPython3();
    if (resolved !== undefined) {
      expect(__testing.candidates).toContain(resolved);
    }
  });

  it("fails closed with no system interpreter: undefined, never python3 off PATH (#14 round 4)", () => {
    vi.spyOn(fs, "accessSync").mockImplementation(() => {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    });
    expect(resolveSystemPython3([undefined, "/nowhere/python3"])).toBeUndefined();
  });

  it("says once per helper, without repeating on each call, why a helper was refused and how the host fixes it", () => {
    const first = reportSystemPythonUnavailable(
      "pinned write helper",
      "set PLAYER_ONE_PINNED_WRITE_PYTHON on the host",
    );
    reportSystemPythonUnavailable("pinned write helper", "set PLAYER_ONE_PINNED_WRITE_PYTHON on the host");
    reportSystemPythonUnavailable("forge skill scanner", "install python3 there");

    expect(first).toContain("pinned write helper refused: no system python3");
    expect(first).toContain("PLAYER_ONE_PINNED_WRITE_PYTHON");
    const events = logged.warn.mock.calls.filter(([, meta]) => meta?.evt === SYSTEM_PYTHON_UNAVAILABLE_EVENT);
    expect(events.map(([, meta]) => meta.helper)).toEqual(["pinned write helper", "forge skill scanner"]);
  });

  it("isolated flag is -I", () => {
    expect(PYTHON_ISOLATED_FLAG).toBe("-I");
  });
});
