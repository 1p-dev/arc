/**
 * LibreOffice is found at a fixed path, never on PATH, and what it can convert
 * is read from the registry files each application installs beside it.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { officeModulesOf, resolveSystemSoffice } from "./system-soffice.js";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "system-soffice-")));

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function executable(relative: string): string {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(target, 0o755);
  return target;
}

describe("resolveSystemSoffice", () => {
  it("never takes a soffice from PATH, the agent-writable tools tree first on it", () => {
    const planted = executable("tools/bin/soffice");
    expect(resolveSystemSoffice([], { PATH: path.dirname(planted) })).toBeUndefined();
  });

  it("takes the first fixed candidate that is an executable file", () => {
    const real = executable("lo/program/soffice");
    expect(resolveSystemSoffice([path.join(root, "missing/soffice"), path.join(root, "lo"), real], {})).toBe(real);
  });

  it("takes PLAYER_ONE_SOFFICE_PATH first, only as an absolute executable", () => {
    const override = executable("override/soffice");
    const fallback = executable("fallback/soffice");
    expect(resolveSystemSoffice([fallback], { PLAYER_ONE_SOFFICE_PATH: ` ${override} ` })).toBe(override);
    expect(resolveSystemSoffice([fallback], { PLAYER_ONE_SOFFICE_PATH: "soffice" })).toBe(fallback);
    expect(resolveSystemSoffice([fallback], { PLAYER_ONE_SOFFICE_PATH: path.join(root, "nope") })).toBe(fallback);
  });
});

describe("officeModulesOf", () => {
  it("reads the installed applications from the registry beside the real program directory", () => {
    const program = executable("debian/lib/libreoffice/program/soffice");
    for (const module of ["impress", "draw"]) {
      fs.mkdirSync(path.join(root, "debian/lib/libreoffice/share/registry"), { recursive: true });
      fs.writeFileSync(path.join(root, `debian/lib/libreoffice/share/registry/${module}.xcd`), "<xcd/>");
    }
    // Debian's /usr/bin/soffice is a link into the program directory.
    const link = path.join(root, "debian/bin/soffice");
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(program, link);
    expect(officeModulesOf(link)).toEqual({ writer: false, calc: false, impress: true, draw: true });
  });

  it("counts every application as present when the layout has no registry it can read", () => {
    const program = executable("unknown-layout/soffice");
    expect(officeModulesOf(program)).toEqual({ writer: true, calc: true, impress: true, draw: true });
  });

  it("counts none when the program is not there", () => {
    expect(officeModulesOf(path.join(root, "gone/soffice"))).toEqual({
      writer: false,
      calc: false,
      impress: false,
      draw: false,
    });
  });
});
