/**
 * The retry action, and the two things about Fold that shape it.
 *
 * There is no "retry these files" route. `POST /projects/:id/notify-changes`
 * takes `changed: [...]` and queues an IndexRepo job over exactly that list --
 * it is the file watcher's own entry point, and it is public. It refuses a
 * non-local project, and it validates every path as normal and relative to the
 * project root (crates/fold-core/src/api/projects.rs, validate_changed_file_path).
 * Both refusals are handled here so neither reaches an operator as a raw 400.
 */

import { describe, expect, it, vi } from "vitest";

import {
  FOLD_RETRY_UNINDEXED_MAX_PATHS,
  retryFoldUnindexed,
  toFoldRelativePath,
} from "../../runtime/src/knowledge/fold-runtime/retry-unindexed.js";

const localProject = { id: "p1", root_path: "/data/workspaces/bay/memory", provider: "local" as const };

function client(overrides: Partial<Parameters<typeof retryFoldUnindexed>[0]> = {}) {
  return {
    notifyChanges: vi.fn(async () => ({ job_id: "job-1", message: "2 changed, 0 removed" })),
    reindexProject: vi.fn(async () => ({
      job_id: "job-2",
      status: "queued",
      message: "queued",
      requested_force: false,
      effective_force: false,
      deduplicated: false,
    })),
    ...overrides,
  };
}

describe("retrying the files Fold could not index", () => {
  it("sends the named files as a targeted job, never a force reindex", async () => {
    const fold = client();

    const result = await retryFoldUnindexed(fold, localProject, {
      paths: ["exports/a.json", "exports/b.json"],
    });

    expect(fold.notifyChanges).toHaveBeenCalledWith("p1", {
      changed: ["exports/a.json", "exports/b.json"],
      removed: [],
    });
    expect(fold.reindexProject).not.toHaveBeenCalled();
    expect(result).toMatchObject({ mode: "files", job_id: "job-1", paths: ["exports/a.json", "exports/b.json"] });
  });

  it("makes an absolute path under the project root relative, because fold only takes relative", async () => {
    const fold = client();

    await retryFoldUnindexed(fold, localProject, {
      paths: ["/data/workspaces/bay/memory/exports/a.json", "./exports/b.json"],
    });

    expect(fold.notifyChanges).toHaveBeenCalledWith("p1", {
      changed: ["exports/a.json", "exports/b.json"],
      removed: [],
    });
  });

  it("refuses a path outside the project root rather than re-rooting it onto someone else's tree", async () => {
    const fold = client();

    const result = await retryFoldUnindexed(fold, localProject, {
      paths: ["/etc/passwd", "../../secrets.env", "exports/ok.json"],
    });

    expect(result.paths).toEqual(["exports/ok.json"]);
    expect(result.rejected).toEqual(["/etc/passwd", "../../secrets.env"]);
  });

  it("reindexes the project incrementally when no files are named", async () => {
    const fold = client();

    const result = await retryFoldUnindexed(fold, localProject);

    expect(fold.notifyChanges).not.toHaveBeenCalled();
    expect(fold.reindexProject).toHaveBeenCalledWith("p1");
    expect(result.mode).toBe("project");
    expect(result.message).toMatch(/incrementally/u);
  });

  it("reindexes the project for a github source, which cannot take a file list", async () => {
    const fold = client();

    const result = await retryFoldUnindexed(fold, { ...localProject, provider: "github" }, { paths: ["a.md"] });

    expect(fold.notifyChanges).not.toHaveBeenCalled();
    expect(result.mode).toBe("project");
    expect(result.message).toMatch(/local project/u);
  });

  it("falls back to the project when fold refuses the list, but not when the endpoint is broken", async () => {
    const refusing = client({
      notifyChanges: vi.fn(async () => {
        throw Object.assign(new Error("bad request"), { status: 400 });
      }),
    });
    expect(await retryFoldUnindexed(refusing, localProject, { paths: ["a.md"] })).toMatchObject({ mode: "project" });

    const broken = client({
      notifyChanges: vi.fn(async () => {
        throw Object.assign(new Error("unauthorised"), { status: 401 });
      }),
    });
    await expect(retryFoldUnindexed(broken, localProject, { paths: ["a.md"] })).rejects.toThrow(/unauthorised/u);
    expect(broken.reindexProject).not.toHaveBeenCalled();
  });

  it("reindexes the project rather than posting a list that has stopped being a list", async () => {
    const fold = client();
    const many = Array.from({ length: FOLD_RETRY_UNINDEXED_MAX_PATHS + 1 }, (_, index) => `file-${index}.md`);

    const result = await retryFoldUnindexed(fold, localProject, { paths: many });

    expect(fold.notifyChanges).not.toHaveBeenCalled();
    expect(result.mode).toBe("project");
  });

  it("deduplicates a repeated path", async () => {
    const fold = client();

    await retryFoldUnindexed(fold, localProject, { paths: ["a.md", "a.md", "./a.md"] });

    expect(fold.notifyChanges).toHaveBeenCalledWith("p1", { changed: ["a.md"], removed: [] });
  });
});

describe("path normalisation", () => {
  /**
   * Containment runs through the canon's `relativeWithin`, the one API in this
   * repository allowed to answer "is this inside that" -- so both spellings of
   * a path take the SAME route and cannot disagree. A relative input is joined
   * onto the root and validated identically, which is why `../` cannot escape
   * by either spelling.
   */
  const root = "/data/workspaces/bay/memory";

  it("accepts a normal relative path, in either spelling", () => {
    expect(toFoldRelativePath("docs/a.md", root)).toBe("docs/a.md");
    expect(toFoldRelativePath("  docs/a.md  ", root)).toBe("docs/a.md");
    expect(toFoldRelativePath("./docs/a.md", root)).toBe("docs/a.md");
    expect(toFoldRelativePath(`${root}/docs/a.md`, root)).toBe("docs/a.md");
    // A doubled separator is a spelling, not an escape: it normalises rather
    // than being refused, so Fold gets a clean path instead of a rejection.
    expect(toFoldRelativePath("docs//a.md", root)).toBe("docs/a.md");
  });

  it("refuses anything that leaves the root, however it is spelled", () => {
    expect(toFoldRelativePath("../a.md", root)).toBeNull();
    expect(toFoldRelativePath("docs/../../a.md", root)).toBeNull();
    expect(toFoldRelativePath("/elsewhere/a.md", root)).toBeNull();
    expect(toFoldRelativePath("/data/workspaces/bay/memory-other/a.md", root)).toBeNull();
  });

  it("refuses the root itself, an empty path, and any path with no root to check it against", () => {
    expect(toFoldRelativePath(`${root}/`, root)).toBeNull();
    expect(toFoldRelativePath(root, root)).toBeNull();
    expect(toFoldRelativePath("", root)).toBeNull();
    // Nothing to validate against is not a reason to trust a path: sending an
    // unvalidated one is how a retry queues work on somebody else's tree.
    expect(toFoldRelativePath("/data/a.md", null)).toBeNull();
    expect(toFoldRelativePath("docs/a.md", null)).toBeNull();
  });
});
