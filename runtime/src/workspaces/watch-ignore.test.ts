import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { countFilesUnder } from "../knowledge/fold-manager.js";
import {
  buildParcelWatcherIgnorePatterns,
  compileCustomWatchIgnore,
  formatCustomWatchIgnoreGlobs,
  isWorkspaceIgnoredCaptureRelativePath,
  isWorkspaceIgnoredDirName,
  isWorkspaceIgnoredRelativePath,
} from "./watch-ignore.js";

const SAMPLE_CAPTURE = "0123456789abcdef0123456789abcdef.json";

describe("watch-ignore shared workspace ignore rules", () => {
  it("ignores tmp at workspace root and at any nested depth below the root", () => {
    expect(isWorkspaceIgnoredDirName("tmp")).toBe(true);
    expect(isWorkspaceIgnoredRelativePath("tmp")).toBe(true);
    expect(isWorkspaceIgnoredRelativePath("tmp/scratch.txt")).toBe(true);
    expect(isWorkspaceIgnoredRelativePath("daedalus/tmp")).toBe(true);
    expect(isWorkspaceIgnoredRelativePath("daedalus/tmp/gwt-r7/file.ts")).toBe(true);
    expect(isWorkspaceIgnoredRelativePath("project/sub/deep/tmp/out.json")).toBe(true);
    expect(isWorkspaceIgnoredRelativePath("project\\sub\\tmp\\out.json")).toBe(true);
  });

  it("does not ignore similar names or paths above/at the root", () => {
    expect(isWorkspaceIgnoredDirName("tmp-notes")).toBe(false);
    expect(isWorkspaceIgnoredDirName("template")).toBe(false);
    expect(isWorkspaceIgnoredRelativePath("")).toBe(false);
    expect(isWorkspaceIgnoredRelativePath(".")).toBe(false);
    expect(isWorkspaceIgnoredRelativePath("..")).toBe(false);
    expect(isWorkspaceIgnoredRelativePath("../tmp/outside.txt")).toBe(false);
    expect(isWorkspaceIgnoredRelativePath("..\\tmp\\outside.txt")).toBe(false);
    expect(isWorkspaceIgnoredRelativePath("tmp.txt")).toBe(false);
    expect(isWorkspaceIgnoredRelativePath("my-tmp/notes.md")).toBe(false);
    expect(isWorkspaceIgnoredRelativePath("templates/tmp-draft.md")).toBe(false);
  });

  it("keeps dot-entries, node_modules, __pycache__, venv, and legacy prompt captures ignored", () => {
    for (const ignored of [
      ".git/HEAD",
      ".cache/pip/wheel",
      ".venv/lib/python3.11/site.py",
      "agent/.DS_Store",
      "agent/..hidden",
      "agent/app/node_modules/pkg/index.js",
      "agent/engine/__pycache__/mod.pyc",
      "agent/venv/bin/python",
      `captures/${SAMPLE_CAPTURE}`,
      `agent/captures/${SAMPLE_CAPTURE}`,
      `agent\\captures\\${SAMPLE_CAPTURE}`,
    ]) {
      expect(isWorkspaceIgnoredRelativePath(ignored), ignored).toBe(true);
    }

    for (const kept of [
      "agent/notes.md",
      "agent/captures/photo.png",
      "agent/captures/notes.json",
      `captures/${SAMPLE_CAPTURE}.bak`,
      SAMPLE_CAPTURE,
    ]) {
      expect(isWorkspaceIgnoredRelativePath(kept), kept).toBe(false);
    }
    expect(isWorkspaceIgnoredCaptureRelativePath(`captures/${SAMPLE_CAPTURE}`)).toBe(true);
    expect(isWorkspaceIgnoredCaptureRelativePath(SAMPLE_CAPTURE)).toBe(false);
  });

  describe("custom watchIgnore patterns (workspaces.watchIgnore)", () => {
    it("matches single segment names at any depth", () => {
      const matcher = compileCustomWatchIgnore(["arc-repos", "vendor-mirror/"]);
      expect(matcher.patterns).toEqual(["arc-repos", "vendor-mirror"]);
      expect(isWorkspaceIgnoredRelativePath("arc-repos", matcher)).toBe(true);
      expect(isWorkspaceIgnoredRelativePath("websites/arc/arc-repos/example-plan-repo/README.md", matcher)).toBe(true);
      expect(isWorkspaceIgnoredRelativePath("websites\\arc\\arc-repos\\example-ops-arc\\script.sh", matcher)).toBe(
        true,
      );
      expect(isWorkspaceIgnoredRelativePath("project/vendor-mirror/lib/a.ts", matcher)).toBe(true);
      expect(isWorkspaceIgnoredRelativePath("websites/arc/arc-repos-notes.md", matcher)).toBe(false);
      expect(isWorkspaceIgnoredRelativePath("websites/arc/rules.md", matcher)).toBe(false);
    });

    it("matches **/subpath patterns at any depth below root", () => {
      const matcher = compileCustomWatchIgnore(["**/arc/arc-repos"]);
      expect(matcher.patterns).toEqual(["**/arc/arc-repos"]);
      expect(isWorkspaceIgnoredRelativePath("arc/arc-repos/example-plan-repo/README.md", matcher)).toBe(true);
      expect(
        isWorkspaceIgnoredRelativePath("websites-workspace-00000000/arc/arc-repos/example-ops-arc/a.sh", matcher),
      ).toBe(true);
      expect(isWorkspaceIgnoredRelativePath("websites-workspace-00000000/arc/rules.md", matcher)).toBe(false);
      expect(isWorkspaceIgnoredRelativePath("other/arc-repos/file.md", matcher)).toBe(false);
    });

    it("matches root-relative path prefixes strictly from the root", () => {
      const matcher = compileCustomWatchIgnore(["websites-workspace-00000000/arc/arc-repos/"]);
      expect(matcher.patterns).toEqual(["websites-workspace-00000000/arc/arc-repos"]);
      expect(isWorkspaceIgnoredRelativePath("websites-workspace-00000000/arc/arc-repos", matcher)).toBe(true);
      expect(
        isWorkspaceIgnoredRelativePath(
          "websites-workspace-00000000/arc/arc-repos/example-plan-repo/README.md",
          matcher,
        ),
      ).toBe(true);
      expect(isWorkspaceIgnoredRelativePath("other-ws/websites-workspace-00000000/arc/arc-repos/a.md", matcher)).toBe(
        false,
      );
      expect(isWorkspaceIgnoredRelativePath("websites-workspace-00000000/arc/rules.md", matcher)).toBe(false);
    });

    it("rejects unsafe patterns and unsupported glob metacharacters so chokidar and parcel match identically", () => {
      const matcher = compileCustomWatchIgnore([
        "",
        "  ",
        ".",
        "..",
        "/etc/passwd",
        "a/../b",
        "*",
        "**",
        "**/",
        "*.log",
        "cache-*",
        "a[1]",
        "{a,b}",
        "!keep",
        "foo/**/bar",
        "arc-repos",
      ]);
      expect(matcher.patterns).toEqual(["arc-repos"]);
      expect(matcher.rejected.map((r) => r.pattern)).toEqual([
        ".",
        "..",
        "/etc/passwd",
        "a/../b",
        "*",
        "**",
        "**/",
        "*.log",
        "cache-*",
        "a[1]",
        "{a,b}",
        "!keep",
        "foo/**/bar",
      ]);
      expect(isWorkspaceIgnoredRelativePath("", matcher)).toBe(false);
      expect(isWorkspaceIgnoredRelativePath(".", matcher)).toBe(false);
      expect(isWorkspaceIgnoredRelativePath("../arc-repos/outside.md", matcher)).toBe(false);
      expect(isWorkspaceIgnoredRelativePath("app/debug.log", matcher)).toBe(false);
      expect(formatCustomWatchIgnoreGlobs(["*.log", "a[1]", "{a,b}", "arc-repos"])).toEqual(["**/arc-repos"]);
    });

    it("formats parcel-compatible relative ignore globs", () => {
      expect(
        formatCustomWatchIgnoreGlobs(["arc-repos", "**/arc/arc-repos", "websites-workspace-00000000/arc/arc-repos/"]),
      ).toEqual(["**/arc-repos", "**/arc/arc-repos", "websites-workspace-00000000/arc/arc-repos"]);
    });
  });

  describe("countFilesUnder uses the shared workspace ignore rules", () => {
    let dir = "";
    afterEach(() => {
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
        dir = "";
      }
    });

    it("counts real files under a /tmp root while skipping tmp/, venv/, __pycache__/, node_modules/, dot-dirs, and captures", () => {
      // Lives inside os.tmpdir() (/tmp/...) to pin that tmp above the root is never skipped.
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "watch-ignore-count-"));
      const write = (rel: string) => {
        const full = path.join(dir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, "x");
      };

      write("real.md");
      write("notes/keep.txt");
      write("captures/photo.png");
      write("tmp.txt");
      // Ignored below root:
      write("tmp/scratch.md");
      write("nested/tmp/deep.md");
      write("venv/lib/a.py");
      write("__pycache__/a.pyc");
      write("node_modules/pkg/index.js");
      write(".cache/a.bin");
      write(`captures/${SAMPLE_CAPTURE}`);

      expect(countFilesUnder(dir)).toBe(4);
    });
  });

  it("appends custom watchIgnore patterns to buildParcelWatcherIgnorePatterns", () => {
    const patterns = buildParcelWatcherIgnorePatterns(["arc-repos", "**/arc/arc-repos", "site/cache"]);
    expect(patterns).toEqual(
      expect.arrayContaining([
        "arc-repos",
        "**/arc-repos",
        "**/arc-repos/**",
        "arc/arc-repos",
        "arc/arc-repos/**",
        "**/arc/arc-repos",
        "**/arc/arc-repos/**",
        "site/cache",
        "site/cache/**",
      ]),
    );
  });
});
