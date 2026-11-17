import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_PINS, pinnedPathRefusal, readPinnedFiles, workspaceRelativePin } from "./pinned-files.js";

describe("readPinnedFiles", () => {
  it.each([undefined, null, []])("no pins is %j", (raw) => {
    expect(readPinnedFiles(raw)).toEqual({ ok: true });
  });

  it("keeps plain workspace paths trimmed, in order and without repeats", () => {
    expect(
      readPinnedFiles([
        " arc/managers/DIRECTIVE.md ",
        "arc/WORKERS.md",
        "arc/managers/DIRECTIVE.md",
        "tasks/T-a1b2-x.md",
      ]),
    ).toEqual({ ok: true, value: ["arc/managers/DIRECTIVE.md", "arc/WORKERS.md", "tasks/T-a1b2-x.md"] });
  });

  it("a non-array is refused by name", () => {
    expect(readPinnedFiles("arc/DIRECTIVE.md")).toEqual({
      ok: false,
      message: "pinnedFiles must be an array of workspace file paths",
    });
  });

  it("a non-string entry is refused", () => {
    expect(readPinnedFiles(["a.md", 7])).toMatchObject({ ok: false });
  });

  it(`more than ${MAX_PINS} distinct pins are refused`, () => {
    const pins = Array.from({ length: MAX_PINS + 1 }, (_, index) => `d/${index}.md`);
    expect(readPinnedFiles(pins)).toEqual({
      ok: false,
      message: `pinnedFiles may name at most ${MAX_PINS} files`,
    });
  });

  // The workspace is not known here: an absolute pin is judged where it is (`workspaceRelativePin`).
  it("an absolute path is not judged here: it waits for the session's workspace", () => {
    expect(readPinnedFiles(["/ws/arc/DIRECTIVE.md", "C:/ws/arc/WORKERS.md", "/etc/passwd"])).toEqual({
      ok: true,
      value: ["/ws/arc/DIRECTIVE.md", "C:/ws/arc/WORKERS.md", "/etc/passwd"],
    });
  });

  // Whatever the workspace is, these can never be inside it, so the start refuses them before it creates anything.
  it.each([
    ["a traversal", "/home/node/.1p/workspaces/library/../../../../etc/passwd"],
    ["a full-width traversal", "/home/node/\uff0e\uff0e/etc/passwd"],
    ["a dot segment", "/home/node/./library/arc/PLAN.md"],
    ["an empty segment", "/home/node//library/arc/PLAN.md"],
    ["a trailing slash", "/home/node/library/arc/"],
    ["a Windows traversal", "C:\\ws\\..\\outside.md"],
    ["a control character", "/home/node/library/PLAN\n.md"],
  ])("an absolute path with %s is refused here, as it can never be inside a workspace", (_case, pin) => {
    expect(readPinnedFiles([pin])).toMatchObject({ ok: false, message: expect.stringContaining("pinnedFiles:") });
  });

  it("a path that is not absolute is still judged here", () => {
    expect(readPinnedFiles(["~/.ssh/id_ed25519"])).toMatchObject({ ok: false });
    expect(readPinnedFiles(["../outside.md"])).toMatchObject({ ok: false });
  });

  it("a refusal names the pin, escaped", () => {
    const read = readPinnedFiles(["../x\n.md"]);
    expect(read.ok).toBe(false);
    expect(!read.ok && read.message).toContain(JSON.stringify("../x\n.md"));
  });
});

describe("pinnedPathRefusal: a pin is a plain path inside the workspace", () => {
  it.each([
    "DIRECTIVE.md",
    "arc/managers/WORKERS.md",
    "tasks/open/T-a1b2-short-name.md",
    "notes/100 percent.md",
    "caf\u00e9/plan.md",
    "...md",
  ])("%s passes", (pin) => {
    expect(pinnedPathRefusal(pin)).toBeUndefined();
  });

  it.each([
    ["parent traversal", "../outside.md"],
    ["traversal inside the path", "arc/../../outside.md"],
    ["a dot segment", "./DIRECTIVE.md"],
    ["an empty segment", "arc//DIRECTIVE.md"],
    ["a trailing slash", "arc/"],
    ["an absolute POSIX path", "/etc/passwd"],
    ["an absolute Windows path", "C:/Windows/win.ini"],
    ["a drive-relative Windows path", "c:secret.md"],
    ["a backslash traversal", "..\\outside.md"],
    ["a backslash separator", "arc\\DIRECTIVE.md"],
    ["a home path", "~/.ssh/id_ed25519"],
    ["percent-encoded traversal", "%2e%2e/outside.md"],
    ["double-encoded traversal", "%252e%252e/outside.md"],
    ["an encoded slash", "arc%2fDIRECTIVE.md"],
    ["a full-width dot-dot segment", "\uff0e\uff0e/outside.md"],
    ["a NUL byte", "DIRECTIVE.md\u0000.png"],
    ["a newline", "DIRECTIVE\n.md"],
    ["the empty string", ""],
    ["an environment file", ".env"],
    ["an environment file below a folder", "repo/.env"],
    ["an environment variant", "repo/.env.production"],
    ["an environment file in another case", "repo/.ENV"],
    ["a full-width environment file", "repo/\uff0e\uff45\uff4e\uff56"],
    ["an environment folder", ".env.d/x.md"],
    ["an over-long path", `${"a/".repeat(300)}x.md`],
  ])("%s is refused", (_rule, pin) => {
    expect(pinnedPathRefusal(pin)).toBeTypeOf("string");
  });

  // Review finding 8: names Windows reads as another file, and names that hide
  // or reorder what they show.
  it.each([
    ["an environment file with a trailing space", ".env "],
    ["an environment file with a trailing dot", "repo/.env."],
    ["a folder name ending in a space", "arc /DIRECTIVE.md"],
    ["a name ending in a dot", "arc/DIRECTIVE."],
    ["an NTFS stream", ".env::$DATA"],
    ["a stream on an ordinary name", "arc/DIRECTIVE.md:hidden"],
    ["a reserved character", "arc/DIRECTIVE<1>.md"],
    ["a quote", 'arc/"DIRECTIVE".md'],
    ["a line separator", "arc/DIRECTIVE\u2028.md"],
    ["a paragraph separator", "arc/DIRECTIVE\u2029.md"],
    ["a right-to-left override", "arc/\u202edm.EVITCERID"],
    ["a bidi isolate", "arc/\u2067DIRECTIVE.md"],
    ["a zero-width space", "arc/DIREC\u200bTIVE.md"],
  ])("a name Windows or a reader would see differently is refused: %s", (_rule, pin) => {
    expect(pinnedPathRefusal(pin)).toBeTypeOf("string");
  });
});

describe("workspaceRelativePin: a full path inside the workspace is the same pin as its relative form", () => {
  const root = "/home/node/.1p/workspaces/library";

  it("a relative path is as written", () => {
    expect(workspaceRelativePin("arc/DIRECTIVE.md", root)).toEqual({ ok: true, pin: "arc/DIRECTIVE.md" });
  });

  it.each([
    ["inside the workspace", `${root}/arc/DIRECTIVE.md`, root],
    ["inside a workspace root written with a trailing slash", `${root}/arc/DIRECTIVE.md`, `${root}/`],
    ["inside a workspace that is the filesystem root", "/arc/DIRECTIVE.md", "/"],
  ])("an absolute path %s is stored relative", (_case, pin, workspace) => {
    expect(workspaceRelativePin(pin, workspace)).toEqual({ ok: true, pin: "arc/DIRECTIVE.md" });
  });

  it.each([
    ["another folder", "/etc/passwd"],
    ["the parent of the workspace", "/home/node/.1p/workspaces/DIRECTIVE.md"],
    ["a sibling workspace whose name starts with the workspace's", `${root}-other/arc/DIRECTIVE.md`],
  ])("an absolute path to %s is refused as outside, with what to do", (_case, pin) => {
    expect(workspaceRelativePin(pin, root)).toEqual({
      ok: false,
      outside: true,
      refusal:
        "is absolute and outside the session's workspace and its project's workspace: name it relative to the workspace",
    });
  });

  // A host with no drives has no such path; one with drives compares them by the canon's rules.
  it.skipIf(process.platform === "win32")("a drive path on a host with no drives is outside", () => {
    expect(workspaceRelativePin("C:/home/node/.1p/workspaces/library/DIRECTIVE.md", root)).toMatchObject({
      ok: false,
      refusal: expect.stringContaining("outside the session's workspace"),
    });
  });

  it("the workspace itself is not a file", () => {
    expect(workspaceRelativePin(root, root)).toMatchObject({ ok: false, refusal: expect.stringContaining("itself") });
  });

  // What is written is judged as written, and what remains after the workspace meets every rule a relative pin meets.
  it.each([
    ["a traversal out of the workspace", `${root}/../../etc/passwd`],
    ["a traversal that returns into it", `${root}/arc/../arc/DIRECTIVE.md`],
    ["a dot segment", `${root}/./arc/DIRECTIVE.md`],
    ["an empty segment", `${root}//arc/DIRECTIVE.md`],
    ["an environment file", `${root}/repo/.env`],
    ["a percent-encoded traversal", `${root}/%2e%2e/outside.md`],
    ["a backslash separator", `${root}/arc\\DIRECTIVE.md`],
    ["a name ending in a dot", `${root}/arc/DIRECTIVE.`],
    ["a trailing slash", `${root}/arc/`],
    ["a control character", `${root}/arc/DIRECTIVE\n.md`],
    ["an over-long path", `${root}/${"a/".repeat(300)}x.md`],
  ])("an absolute path with %s is refused", (_case, pin) => {
    expect(workspaceRelativePin(pin, root)).toMatchObject({ ok: false });
  });

  describe("a workspace reached through a link", () => {
    let base = "";
    beforeAll(() => {
      base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pinned-files-")));
      fs.mkdirSync(path.join(base, "real", "arc"), { recursive: true });
      fs.symlinkSync(path.join(base, "real"), path.join(base, "alias"));
    });
    afterAll(() => {
      fs.rmSync(base, { recursive: true, force: true });
    });

    it("is the same workspace, whichever way the path is written", () => {
      const pin = path.join(base, "alias", "arc", "DIRECTIVE.md");
      expect(workspaceRelativePin(pin, path.join(base, "real"))).toEqual({ ok: true, pin: "arc/DIRECTIVE.md" });
    });

    it("a link inside the workspace that points out is still named by its own path, for the read to refuse", () => {
      fs.symlinkSync(os.tmpdir(), path.join(base, "real", "out"));
      const pin = path.join(base, "real", "out", "x.md");
      expect(workspaceRelativePin(pin, path.join(base, "real"))).toEqual({ ok: true, pin: "out/x.md" });
    });
  });
});
