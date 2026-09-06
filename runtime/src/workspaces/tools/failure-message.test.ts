import { describe, expect, it } from "vitest";
import { stripHostPaths, workspaceFailureMessage } from "./failure-message.js";

/**
 * 0.3.197 shakedown, 14.2. `workspace_write_file` with an empty `path` answered
 * with the raw errno string, which carries the absolute host path of the
 * workspace root: the agent learned nothing about its own mistake and learned
 * where the instance keeps its files.
 */

function errno(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

describe("workspaceFailureMessage", () => {
  it("names the reason for the shakedown's own error, and drops the host path", () => {
    const message = workspaceFailureMessage(
      errno("EISDIR", "EISDIR: illegal operation on a directory, open '/data/workspaces/6288bb42/'"),
      "notes/report.md",
    );

    expect(message).toBe("'notes/report.md': that path is a directory, not a file (EISDIR).");
    expect(message).not.toContain("/data/workspaces");
  });

  it.each([
    ["ENOENT", "that path does not exist"],
    ["EACCES", "that path is not writable"],
    ["ENOSPC", "the workspace is out of space"],
    ["ENOTDIR", "a parent of that path is a file, not a directory"],
  ])("names the reason for %s", (code, reason) => {
    const message = workspaceFailureMessage(
      errno(code, `${code}: something, open '/home/node/.openclaw/x'`),
      "a/b.txt",
    );

    expect(message).toContain(reason);
    expect(message).not.toContain("/home/node");
  });

  it("keeps an unrecognised failure legible, minus every absolute path", () => {
    const message = workspaceFailureMessage(
      new Error("rename failed from /srv/data/a.txt to /srv/data/b.txt"),
      "a.txt",
    );

    expect(message).toContain("rename failed");
    expect(message).not.toContain("/srv/data");
    // The caller's own path is what it can act on.
    expect(message).toContain("a.txt");
  });

  it("says something when the error carries no message at all", () => {
    expect(workspaceFailureMessage(new Error(""))).toBe("the workspace operation failed");
  });
});

describe("stripHostPaths", () => {
  it.each([
    ["a posix path", "open '/data/state/openclaw.json' failed"],
    ["a home path", "cannot read /home/node/.openclaw/workspaces/x/y.md"],
    ["a windows path", "cannot read C:\\Users\\node\\workspaces\\x.md"],
    ["a file url", "fetch file:///data/workspaces/6288bb42/report.md refused"],
  ])("removes %s", (_label, text) => {
    const scrubbed = stripHostPaths(text, "report.md");

    expect(scrubbed).not.toMatch(/\/data|\/home|C:\\/);
    expect(scrubbed).toContain("report.md");
  });

  it("leaves a message with no absolute path alone", () => {
    expect(stripHostPaths("the file is too large", "x.md")).toBe("the file is too large");
  });

  it("does not mistake a workspace-relative path for a host path", () => {
    expect(stripHostPaths("notes/report.md is protected", "notes/report.md")).toBe("notes/report.md is protected");
  });
});
