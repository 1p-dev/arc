import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ensureMediaLocalRoots,
  filterPresentMediaLocalRoots,
  getAgentScopedMediaLocalRoots,
  getDefaultMediaLocalRoots,
  resetEnsuredMediaLocalRootsForTest,
} from "./local-roots.js";

function normalizeHostPath(value: string): string {
  return path.normalize(path.resolve(value));
}

describe("local media roots", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("keeps temp, media cache, and workspace roots by default", () => {
    const stateDir = path.join("/tmp", "openclaw-media-roots-state");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);

    const roots = getDefaultMediaLocalRoots();
    const normalizedRoots = roots.map(normalizeHostPath);

    expect(normalizedRoots).toContain(normalizeHostPath(path.join(stateDir, "media")));
    expect(normalizedRoots).toContain(normalizeHostPath(path.join(stateDir, "workspace")));
    expect(normalizedRoots).toContain(normalizeHostPath(path.join(stateDir, "sandboxes")));
    expect(normalizedRoots).not.toContain(normalizeHostPath(path.join(stateDir, "agents")));
    expect(roots.length).toBeGreaterThanOrEqual(3);
  });

  it("adds the active agent workspace without re-opening broad agent state roots", () => {
    const stateDir = path.join("/tmp", "openclaw-agent-media-roots-state");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);

    const roots = getAgentScopedMediaLocalRoots({}, "ops");
    const normalizedRoots = roots.map(normalizeHostPath);

    expect(normalizedRoots).toContain(normalizeHostPath(path.join(stateDir, "workspace-ops")));
    expect(normalizedRoots).toContain(normalizeHostPath(path.join(stateDir, "sandboxes")));
    expect(normalizedRoots).not.toContain(normalizeHostPath(path.join(stateDir, "agents")));
  });
});

/**
 * Issue #429: the four default roots are returned unconditionally, but on a k8s
 * tenant `<stateDir>/workspace` and `<stateDir>/sandboxes` do not exist -- so
 * once #423 started naming the roots in the tool description, agents were being
 * pointed at directories that were not on their instance.
 */
describe("media local roots on disk", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    resetEnsuredMediaLocalRootsForTest();
  });

  it("creates the missing roots, privately", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-ensure-roots-"));
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    try {
      expect(fs.existsSync(path.join(stateDir, "workspace"))).toBe(false);
      expect(fs.existsSync(path.join(stateDir, "sandboxes"))).toBe(false);

      ensureMediaLocalRoots();

      for (const name of ["media", "workspace", "sandboxes"]) {
        const dir = path.join(stateDir, name);
        expect(fs.statSync(dir).isDirectory()).toBe(true);
        // 0700: these hold user media. The same mode ensureMediaDir() uses, which
        // is why <stateDir>/media is private on k8s.
        expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
      }
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("leaves an existing root's permissions alone", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-ensure-keep-"));
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    const existing = path.join(stateDir, "media");
    fs.mkdirSync(existing, { mode: 0o755 });
    fs.chmodSync(existing, 0o755);
    try {
      ensureMediaLocalRoots();
      // mai's roots are 0775 from an older umask. Tightening a directory this
      // function did not create breaks things it cannot see from here.
      expect(fs.statSync(existing).mode & 0o777).toBe(0o755);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("never throws when the roots cannot be created", () => {
    // A read-only or full filesystem must degrade the advice, not tool registration.
    //
    // The unwritable fixture is a FILE standing where a parent directory should
    // be, so mkdir fails ENOTDIR at once. Do not reach for a /proc path here:
    // fs.mkdirSync(..., { recursive: true }) under /proc hangs forever on WSL2
    // rather than returning EACCES, which wedges the whole run.
    const blocker = path.join(os.tmpdir(), `openclaw-not-a-dir-${process.pid}`);
    fs.writeFileSync(blocker, "");
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(blocker, "state"));
    try {
      expect(() => ensureMediaLocalRoots()).not.toThrow();
    } finally {
      fs.rmSync(blocker, { force: true });
    }
  });

  it("still returns every root for the access check, present or not", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-roots-complete-"));
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    try {
      const roots = getDefaultMediaLocalRoots().map(normalizeHostPath);
      // The workspace root is load-bearing even when absent: assertLocalMediaAllowed
      // finds the root whose basename is "workspace" to locate the state dir and
      // refuse sibling per-agent workspace-<agent> trees. Dropping it from this
      // list opens one agent's workspace to another.
      expect(roots).toContain(normalizeHostPath(path.join(stateDir, "workspace")));
      expect(roots).toContain(normalizeHostPath(path.join(stateDir, "sandboxes")));
      expect(roots.some((root) => path.basename(root) === "workspace")).toBe(true);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe("filterPresentMediaLocalRoots", () => {
  it("drops what is genuinely absent and keeps what is there", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-filter-"));
    const present = path.join(stateDir, "here");
    fs.mkdirSync(present);
    try {
      expect(filterPresentMediaLocalRoots([present, path.join(stateDir, "gone")])).toEqual([
        present,
      ]);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("keeps a root it is not allowed to stat", () => {
    // We cannot tell, and hiding a root the guard would accept is the worse
    // error, so only a definite ENOENT/ENOTDIR counts as absent.
    const denied = "/srv/openclaw-permission-denied-probe";
    const refuse = (code: string) => () => {
      const err = new Error(code) as NodeJS.ErrnoException;
      err.code = code;
      throw err;
    };

    expect(filterPresentMediaLocalRoots([denied], { statSync: refuse("EACCES") })).toEqual([
      denied,
    ]);
    expect(filterPresentMediaLocalRoots([denied], { statSync: refuse("ELOOP") })).toEqual([denied]);
    expect(filterPresentMediaLocalRoots([denied], { statSync: refuse("ENOENT") })).toEqual([]);
    expect(filterPresentMediaLocalRoots([denied], { statSync: refuse("ENOTDIR") })).toEqual([]);
  });
});
