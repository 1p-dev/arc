/**
 * The names a set is offered under, held against the component's OWN validator.
 *
 * `safeRelativePath` and the manifest's collision rule are imported from the
 * instance transfer component as the authority: this module exists only so the
 * component never refuses a set over what a person called a file, so a parity
 * pin is the honest test of it. Nothing here edits or wraps the component.
 */

import { describe, expect, it } from "vitest";
import { safeRelativePath } from "../../instance-transfer/validation.js";
import { a2aSafeAttachmentName, a2aSafeTransferRelativePaths } from "./transfer-relative-paths.js";

/** The component's own collision rule over a whole manifest, restated as a checker. */
function collides(paths: readonly string[]): boolean {
  const names = new Set<string>();
  const parents = new Set<string>();
  for (const relativePath of paths) {
    const name = relativePath.toLowerCase();
    if (names.has(name) || parents.has(name)) {
      return true;
    }
    const parts = name.split("/");
    parts.pop();
    while (parts.length) {
      const parent = parts.join("/");
      if (names.has(parent)) {
        return true;
      }
      parents.add(parent);
      parts.pop();
    }
    names.add(name);
  }
  return false;
}

function expectOfferable(paths: readonly string[]): void {
  for (const relativePath of paths) {
    expect(safeRelativePath(relativePath), JSON.stringify(relativePath)).toBe(true);
  }
  expect(collides(paths), JSON.stringify(paths)).toBe(false);
}

describe("a set's relative paths", () => {
  it("keeps a folder's tree, relative to what the files share, and never the upload directory", () => {
    expect(
      a2aSafeTransferRelativePaths([
        { path: "kb/handbook/intro.md" },
        { path: "kb/handbook/policies/leave.md" },
        { path: "kb/handbook/policies/expenses/2026.pdf" },
      ]),
    ).toEqual(["intro.md", "policies/leave.md", "policies/expenses/2026.pdf"]);
    // Uploads sit in one dated directory, which is this instance's business and nobody else's.
    expect(
      a2aSafeTransferRelativePaths([
        { path: "attachments/2026/sep/21/photo (2).jpg", fileName: "photo.jpg" },
        { path: "attachments/2026/sep/21/notes.txt", fileName: "notes.txt" },
      ]),
    ).toEqual(["photo.jpg", "notes.txt"]);
    // Each upload also has a random folder of its own. Two files of one name still arrive side by side.
    expect(
      a2aSafeTransferRelativePaths([
        { path: "attachments/2026/dec/24/1a2b3c4d/photo.jpg", fileName: "photo.jpg" },
        { path: "attachments/2026/dec/24/5e6f7a8b/photo.jpg", fileName: "photo.jpg" },
        { path: "attachments/2026/dec/24/9c0d1e2f/notes.txt", fileName: "notes.txt" },
      ]),
    ).toEqual(["photo.jpg", "photo (2).jpg", "notes.txt"]);
    // So do a sandboxed agent's copies of two uploads.
    const copies = `media/inbound/${"ab".repeat(16)}/operator`;
    expect(
      a2aSafeTransferRelativePaths([{ path: `${copies}/1a2b3c4d/a.png` }, { path: `${copies}/5e6f7a8b/b.png` }]),
    ).toEqual(["a.png", "b.png"]);
    // A folder of a person's own that only looks like one is kept.
    expect(a2aSafeTransferRelativePaths([{ path: "kb/1a2b3c4d/a.md" }, { path: "kb/5e6f7a8b/a.md" }])).toEqual([
      "1a2b3c4d/a.md",
      "5e6f7a8b/a.md",
    ]);
    // One file is its name alone, and the person's own name for it wins.
    expect(a2aSafeTransferRelativePaths([{ path: "deep/down/here/report-7f3a.pdf", fileName: "Report.pdf" }])).toEqual([
      "Report.pdf",
    ]);
    expect(a2aSafeTransferRelativePaths([])).toEqual([]);
  });

  it("turns every name the component would refuse into one it takes, and never drops a file", () => {
    const hostile = [
      "report: final?.txt",
      "trailing dot.",
      "trailing space ",
      "back\\slash.txt",
      "con",
      "NUL.txt",
      "com\u00b9.log",
      "lpt\u00b2",
      "zero\u200bwidth.txt",
      "soft\u00adhyphen.txt",
      "rlo\u202efdp.exe",
      "line\u2028sep.txt",
      "cafe\u0301.txt",
      "tab\tname.txt",
      'quote"s<and>pipes|.txt',
      "...",
      "",
      "   ",
      "x".repeat(500),
      // 121 UTF-16 units before the cut lands in the middle of a pair.
      `a${"\u{1F600}".repeat(200)}`,
      "\ud800lone-surrogate.txt",
    ];
    const paths = a2aSafeTransferRelativePaths(
      hostile.map((fileName, index) => ({ path: `attachments/${index}`, fileName })),
    );
    expect(paths).toHaveLength(hostile.length);
    expectOfferable(paths);
    // The same names as DIRECTORIES, which are refused by the same rules.
    const nested = a2aSafeTransferRelativePaths([
      ...hostile.map((directory, index) => ({ path: `root/${directory}/file-${index}.txt` })),
      { path: "root/other/keep.txt" },
    ]);
    expect(nested).toHaveLength(hostile.length + 1);
    expectOfferable(nested);
  });

  it("gives case aliases, repeats and a file that is also a folder each a name of their own", () => {
    const paths = a2aSafeTransferRelativePaths([
      { path: "a/Report.pdf" },
      { path: "a/report.PDF", fileName: "report.pdf" },
      { path: "b/x", fileName: "Report.pdf" },
      { path: "a/docs" },
      { path: "a/docs/inner.txt" },
      { path: "a/Docs/second.txt" },
      { path: "a/noext" },
      { path: "a/NOEXT" },
    ]);
    expectOfferable(paths);
    expect(paths).toEqual([
      "a/Report.pdf",
      "a/report (2).pdf",
      "b/Report.pdf",
      "a/docs (2)",
      "a/docs/inner.txt",
      // ONE folder, under its first spelling.
      "a/docs/second.txt",
      "a/noext",
      "a/NOEXT (2)",
    ]);
  });

  it("drops a path's place, never its name, when the whole would be longer than the component takes", () => {
    const deep = Array.from({ length: 12 }, (_, index) => `${"d".repeat(110)}${index}`).join("/");
    const paths = a2aSafeTransferRelativePaths([{ path: `${deep}/leaf.txt` }, { path: "short/other.txt" }]);
    expect(paths).toEqual(["leaf.txt", "short/other.txt"]);
    expectOfferable(paths);
  });

  it("holds 2,000 files with one name, which is the most a set may carry", () => {
    const paths = a2aSafeTransferRelativePaths(
      Array.from({ length: 2_000 }, (_, index) => ({ path: `attachments/${index}/scan.pdf`, fileName: "scan.pdf" })),
    );
    expect(new Set(paths.map((entry) => entry.toLowerCase())).size).toBe(2_000);
    expectOfferable(paths);
  });
});

describe("one display name as a filename segment", () => {
  it("keeps an ordinary name", () => {
    expect(a2aSafeAttachmentName("q3 report.csv", "fallback.bin")).toBe("q3 report.csv");
  });

  it("never lets a name choose a directory", () => {
    for (const raw of ["../../etc/passwd", "/etc/passwd", "a/b/c.txt", "..\\..\\win.ini", "C:\\x\\y.txt"]) {
      const safe = a2aSafeAttachmentName(raw, "fallback.bin");
      expect(safe).not.toContain("/");
      expect(safe).not.toContain("\\");
      expect(safe.startsWith(".")).toBe(false);
    }
  });

  it("falls back when nothing usable is left, rather than writing an empty name", () => {
    for (const raw of [undefined, "", "...", "/"]) {
      expect(a2aSafeAttachmentName(raw, "fallback.bin")).toBe("fallback.bin");
    }
  });

  it("bounds the length, prefixes a Windows device name, and drops a trailing dot or space", () => {
    expect(a2aSafeAttachmentName("x".repeat(500), "fallback.bin")).toHaveLength(120);
    for (const raw of ["NUL", "nul.txt", "CON.log", "com4", "LPT9.dat", "aux.tar.gz"]) {
      expect(a2aSafeAttachmentName(raw, "fallback.bin").startsWith("_")).toBe(true);
    }
    for (const raw of ["console.log", "nulls.csv", "com10.bin", "lpt.txt"]) {
      expect(a2aSafeAttachmentName(raw, "fallback.bin").startsWith("_")).toBe(false);
    }
    expect(a2aSafeAttachmentName("report.txt.", "f")).toBe("report.txt");
    expect(a2aSafeAttachmentName("report.txt. ", "f")).toBe("report.txt");
  });
});
