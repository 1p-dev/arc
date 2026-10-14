/**
 * Deploy-77 D1: `bundledTemplatesDir()` honoured AGENCY_BUNDLED_TEMPLATES_DIR
 * unconditionally. A stale Apr-23 systemd drop-in on mai pointed it at the
 * retired $EXT/templates, which ruling R4's convergence removed -- so the
 * gallery served 0 of 77 templates and createFromTemplate was blocked. The
 * three flowdown content overrides are existence-checked; this pins that the
 * templates override now matches: a missing directory falls through to the
 * canon, a real one still wins (the gallery-index pre-builder's use).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { bundledTemplatesDir } from "../../runtime/src/agents/template-registry.js";
import { resolvePlayerOneBundledTemplatesDir } from "../../runtime/src/canon/bundled-templates.js";

let saved: string | undefined;
let tmpDir: string;

beforeEach(() => {
  saved = process.env.AGENCY_BUNDLED_TEMPLATES_DIR;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "templates-override-"));
});

afterEach(() => {
  if (saved === undefined) delete process.env.AGENCY_BUNDLED_TEMPLATES_DIR;
  else process.env.AGENCY_BUNDLED_TEMPLATES_DIR = saved;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("the bundled-templates override", () => {
  it("falls through to the canon when the override names a directory that is gone", () => {
    process.env.AGENCY_BUNDLED_TEMPLATES_DIR = path.join(tmpDir, "gone");
    const dir = bundledTemplatesDir();
    expect(dir).toBe(resolvePlayerOneBundledTemplatesDir());
    expect(dir.endsWith(path.join("assets", "templates"))).toBe(true);
    // The fallthrough is a REAL gallery, not a differently-spelled miss.
    expect(fs.existsSync(path.join(dir, "packs"))).toBe(true);
  });

  it("still honours an override that exists -- the index pre-builder's use", () => {
    const real = path.join(tmpDir, "gallery");
    fs.mkdirSync(real, { recursive: true });
    process.env.AGENCY_BUNDLED_TEMPLATES_DIR = real;
    expect(bundledTemplatesDir()).toBe(real);
  });

  it("answers the canon with no override set", () => {
    delete process.env.AGENCY_BUNDLED_TEMPLATES_DIR;
    expect(bundledTemplatesDir()).toBe(resolvePlayerOneBundledTemplatesDir());
  });
});
