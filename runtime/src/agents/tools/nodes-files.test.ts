// The Sidekick Files verbs as the `nodes` tool reads them (the wire contract
// in private-repo/1p/plans/sidekick/PLAN.md section 6). The rules this file holds: a
// payload is read tolerantly in one direction only, a cut listing or read says
// so, and every refusal names a next move that is not a retry.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  buildFsReadTruncationMarker,
  describeFsListing,
  describeFsReadFile,
  describeFsStat,
  describeFsWrite,
  FS_LIST_COMMAND,
  FS_READ_COMMAND,
  FS_STAT_COMMAND,
  FS_WRITE_COMMAND,
  fsListParams,
  fsPath,
  fsReadBytes,
  fsReadParams,
  fsReadTempPath,
  fsWriteParams,
  parseFsListPayload,
  describeFsRoot,
  parseFsReadPayload,
  parseFsRoot,
  parseFsStatPayload,
  parseFsWritePayload,
  readRefusalRoots,
  SIDEKICK_FILES_MODE_NEEDED,
  sidekickFilesFailureText,
  sidekickFilesMessageFailure,
  sidekickFilesPayloadFailure,
  writeFsReadPayloadToFile,
} from "./nodes-files.js";
import { classifyToolError } from "./tool-error-context.js";

const TMP = mkdtempSync(path.join(tmpdir(), "sidekick-files-"));

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});

const LISTING = {
  root: { label: "Documents", access: "rw" },
  path: "/Users/operator/Documents",
  entries: [
    { name: "march.pdf", kind: "file", size: 48_213, modifiedAtMs: 1_757_000_000_000 },
    { name: "invoices", kind: "dir" },
    { name: "april.pdf", kind: "file", size: 51_902 },
  ],
};

describe("the verbs", () => {
  it("takes its names from the contract, and reads sit lower than a write", () => {
    expect([FS_LIST_COMMAND, FS_STAT_COMMAND, FS_READ_COMMAND, FS_WRITE_COMMAND]).toEqual([
      "fs.list",
      "fs.stat",
      "fs.read",
      "fs.write",
    ]);
    // Observe only offers Read files, with every grant applied read-only, so a
    // write is the one verb here that needs Change things.
    for (const command of [FS_LIST_COMMAND, FS_STAT_COMMAND, FS_READ_COMMAND]) {
      expect(SIDEKICK_FILES_MODE_NEEDED[command]).toBe("Observe only");
    }
    expect(SIDEKICK_FILES_MODE_NEEDED[FS_WRITE_COMMAND]).toBe("Change things");
  });
});

describe("parseFsListPayload", () => {
  it("reads the entries and keeps what the computer did not send absent", () => {
    const listing = parseFsListPayload(LISTING);
    expect(listing.root).toEqual({ label: "Documents", access: "rw" });
    expect(listing.entries).toHaveLength(3);
    expect(listing.entries[1]).toEqual({ name: "invoices", kind: "dir" });
    expect(listing.truncated).toBeUndefined();
  });

  it("drops a row whose kind it cannot place rather than calling it a file", () => {
    // Reading a socket or a device node as a file is how a read hangs on
    // somebody's computer, so an unknown kind is dropped, not defaulted.
    const listing = parseFsListPayload({
      path: "/tmp",
      entries: [{ name: "printer", kind: "device" }, { name: "notes.txt", kind: "file" }, { kind: "file" }],
    });
    expect(listing.entries).toEqual([{ name: "notes.txt", kind: "file" }]);
  });

  it("refuses a payload with no path or no entries", () => {
    expect(() => parseFsListPayload({ entries: [] })).toThrow("invalid fs.list payload");
    expect(() => parseFsListPayload({ path: "/tmp" })).toThrow("invalid fs.list payload");
  });
});

describe("parseFsRoot", () => {
  it("reads the grant the companion sends, label and access", () => {
    expect(parseFsRoot({ label: "Documents", access: "rw" })).toEqual({ label: "Documents", access: "rw" });
    expect(describeFsRoot({ label: "Documents", access: "rw" })).toBe("Documents (rw)");
  });

  // A companion older than the object form sends the label on its own, and a
  // listing that dropped it would stop saying which grant it came out of.
  it("still reads a bare label, and says it without inventing an access", () => {
    expect(parseFsRoot("Projects")).toEqual({ label: "Projects" });
    expect(describeFsRoot({ label: "Projects" })).toBe("Projects");
  });

  // Calling a folder writable when it is not is how the model plans a write the
  // computer will refuse, so an access it cannot place is dropped, not guessed.
  it("drops an access it cannot place and keeps the label", () => {
    expect(parseFsRoot({ label: "Projects", access: "write" })).toEqual({ label: "Projects" });
    expect(parseFsRoot({ access: "rw" })).toBeUndefined();
    expect(parseFsRoot(undefined)).toBeUndefined();
  });
});

describe("describeFsListing", () => {
  it("puts folders first, then names in order, with the sizes it was given", () => {
    expect(describeFsListing(parseFsListPayload(LISTING))).toBe(
      [
        "/Users/operator/Documents (in Documents (rw)): 3 entries.",
        "",
        "name       kind  size",
        "invoices   dir",
        "april.pdf  file  51,902",
        "march.pdf  file  48,213",
      ].join("\n"),
    );
  });

  it("says when the computer stopped early, so a missing file is not read as absent", () => {
    const text = describeFsListing(parseFsListPayload({ ...LISTING, truncated: true }));
    expect(text.split("\n")[0]).toBe(
      "/Users/operator/Documents (in Documents (rw)): 3 entries, and the computer stopped there; list a subfolder to see the rest.",
    );
  });

  it("answers an empty folder in one line, and counts one entry in the singular", () => {
    expect(describeFsListing({ path: "/tmp/empty", entries: [] })).toBe("/tmp/empty: 0 entries.");
    expect(describeFsListing({ path: "/tmp/one", entries: [{ name: "a", kind: "file" }] }).split("\n")[0]).toBe(
      "/tmp/one: 1 entry.",
    );
  });
});

describe("describeFsStat", () => {
  it("says what it is, how big, when it changed and whether it can be written", () => {
    expect(
      describeFsStat(
        parseFsStatPayload({
          path: "/Users/operator/Documents/march.pdf",
          kind: "file",
          size: 48_213,
          modifiedAtMs: 1_757_000_000_000,
          readOnly: false,
        }),
      ),
    ).toBe("/Users/operator/Documents/march.pdf: file, 48,213 bytes, modified 2025-09-04T15:33:20.000Z, writable.");
  });

  it("states an absence rather than substituting a default", () => {
    expect(describeFsStat(parseFsStatPayload({ path: "/tmp/x", kind: "dir" }))).toBe("/tmp/x: dir.");
    expect(() => parseFsStatPayload({ path: "/tmp/x" })).toThrow("invalid fs.stat payload");
  });
});

describe("describeFsWrite", () => {
  it("says whether it replaced the file or added to it", () => {
    const written = parseFsWritePayload({ path: "/Users/operator/Documents/notes.txt", bytesWritten: 1204 });
    expect(describeFsWrite(written)).toBe("Wrote 1,204 bytes to /Users/operator/Documents/notes.txt.");
    expect(describeFsWrite(written, true)).toBe("Appended 1,204 bytes to /Users/operator/Documents/notes.txt.");
    expect(() => parseFsWritePayload({ path: "/tmp/x" })).toThrow("invalid fs.write payload");
  });
});

describe("parseFsReadPayload", () => {
  it("takes only the two encodings the contract has", () => {
    expect(parseFsReadPayload({ path: "/tmp/a", encoding: "utf8", content: "hi", size: 2 })).toEqual({
      path: "/tmp/a",
      encoding: "utf8",
      content: "hi",
      size: 2,
    });
    expect(() => parseFsReadPayload({ path: "/tmp/a", encoding: "latin1", content: "hi" })).toThrow(
      "invalid fs.read payload",
    );
  });

  it("reads an empty file as empty rather than as a failure", () => {
    expect(parseFsReadPayload({ path: "/tmp/a", encoding: "utf8", content: "" }).content).toBe("");
  });
});

describe("buildFsReadTruncationMarker", () => {
  it("names both losses separately, because the remedies differ", () => {
    expect(
      buildFsReadTruncationMarker({
        shown: 20_000,
        received: 812_340,
        receivedBytes: 812_340,
        size: 4_000_000,
        continueAt: 812_340,
        filePath: "/tmp/player-one-fs-read-1.txt",
      }),
    ).toBe(
      "[file truncated: showing first 20,000 of 812,340 chars; " +
        "the whole of what the computer sent is at /tmp/player-one-fs-read-1.txt; " +
        "the computer stopped the read at 812,340 of 4,000,000 bytes, so read on with offset=812340]",
    );
  });

  // A-1125-38: the offset it gave was the bytes received, wrong for a read that began past the start.
  it("counts the offset to read on from the file's start, not from where the read began", () => {
    expect(
      buildFsReadTruncationMarker({
        shown: 1_000,
        received: 1_000,
        receivedBytes: 1_000,
        size: 9_000,
        continueAt: 3_000,
      }),
    ).toBe(
      "[file truncated: showing first 1,000 of 1,000 chars; the computer stopped the read at 1,000 of 9,000 bytes, so read on with offset=3000]",
    );
  });

  it("says only what happened when the computer sent the whole of it", () => {
    expect(
      buildFsReadTruncationMarker({
        shown: 20_000,
        received: 40_000,
        receivedBytes: 40_000,
        filePath: "/tmp/player-one-fs-read-2.txt",
      }),
    ).toBe(
      "[file truncated: showing first 20,000 of 40,000 chars; the whole of what the computer sent is at /tmp/player-one-fs-read-2.txt]",
    );
  });
});

describe("the file a read lands in", () => {
  it("keeps the source extension, and refuses to build a name out of anything else", () => {
    expect(
      path.basename(
        fsReadTempPath({ sourcePath: "C:\\Users\\operator\\march.PDF", encoding: "base64", tmpDir: TMP, id: "a" }),
      ),
    ).toMatch(/-fs-read-a\.pdf$/);
    expect(path.basename(fsReadTempPath({ sourcePath: "/etc/hosts", encoding: "utf8", tmpDir: TMP, id: "b" }))).toMatch(
      /-fs-read-b\.txt$/,
    );
    expect(
      path.basename(fsReadTempPath({ sourcePath: "/tmp/backup.2026-09-06", encoding: "base64", tmpDir: TMP, id: "c" })),
    ).toMatch(/-fs-read-c\.bin$/);
  });

  it("writes the bytes the computer sent, whichever encoding they arrived in", async () => {
    const text = fsReadTempPath({ sourcePath: "/tmp/notes.txt", encoding: "utf8", tmpDir: TMP, id: "d" });
    const written = await writeFsReadPayloadToFile(text, {
      path: "/tmp/notes.txt",
      encoding: "utf8",
      content: "hello",
    });
    expect(written.bytes).toBe(5);
    expect(readFileSync(text, "utf8")).toBe("hello");

    const binary = fsReadTempPath({ sourcePath: "/tmp/a.png", encoding: "base64", tmpDir: TMP, id: "e" });
    const png = await writeFsReadPayloadToFile(binary, {
      path: "/tmp/a.png",
      encoding: "base64",
      content: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64"),
    });
    expect(png.bytes).toBe(4);
    expect([...readFileSync(binary)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  it("counts the bytes of a read, not its characters", () => {
    expect(fsReadBytes({ path: "/tmp/a", encoding: "utf8", content: "é" }).length).toBe(2);
  });

  it("says how much of the file the one it wrote holds", () => {
    expect(
      describeFsReadFile({ path: "/tmp/big.csv", encoding: "utf8", content: "x", size: 4_000_000 }, 1_000_000),
    ).toBe("Read 1,000,000 of 4,000,000 bytes of text from /tmp/big.csv.");
    expect(describeFsReadFile({ path: "/tmp/a.png", encoding: "base64", content: "x" }, 900)).toBe(
      "Read 900 bytes of binary from /tmp/a.png.",
    );
  });
});

describe("the params that go out", () => {
  it("needs a path the computer can resolve, since it has no working directory", () => {
    expect(fsPath("/Users/operator/Documents", "fs_list")).toBe("/Users/operator/Documents");
    expect(fsPath("~/Documents", "fs_list")).toBe("~/Documents");
    expect(fsPath("C:\\Users\\operator", "fs_list")).toBe("C:\\Users\\operator");
    expect(() => fsPath("Documents/march.pdf", "fs_read")).toThrow(
      /relative and the computer has no working directory/,
    );
    expect(() => fsPath("  ", "fs_stat")).toThrow("fs_stat needs path");
  });

  it("sends only what the caller asked for", () => {
    expect(fsListParams({ path: "/tmp" })).toEqual({ path: "/tmp" });
    expect(fsListParams({ path: "/tmp", depth: 2, includeHidden: true })).toEqual({
      path: "/tmp",
      depth: 2,
      includeHidden: true,
    });
    expect(fsReadParams({ path: "/tmp/a", offset: 0 })).toEqual({ path: "/tmp/a", offset: 0 });
  });

  it("refuses a range that cannot mean anything", () => {
    expect(() => fsReadParams({ path: "/tmp/a", offset: -1 })).toThrow("cannot be negative");
    expect(() => fsReadParams({ path: "/tmp/a", maxBytes: 0 })).toThrow("greater than zero");
  });

  it("always names the encoding it is writing, and refuses a write with no content", () => {
    expect(fsWriteParams({ path: "/tmp/a", content: "hi", append: true })).toEqual({
      path: "/tmp/a",
      content: "hi",
      encoding: "utf8",
      append: true,
    });
    expect(fsWriteParams({ path: "/tmp/a", content: "" })).toMatchObject({ content: "", encoding: "utf8" });
    expect(() => fsWriteParams({ path: "/tmp/a" })).toThrow("fs_write needs content");
  });
});

describe("sidekickFilesFailureText", () => {
  it("names the folders the user actually granted when a path falls outside them", () => {
    expect(sidekickFilesFailureText({ code: "SIDEKICK_FS_OUTSIDE_ROOTS", roots: "Documents rw, Projects r" })).toBe(
      "that path is outside the folders the user granted (Documents rw, Projects r); ask the user to add it on the connection page",
    );
    // No caps to read: the computer's own words are better than nothing.
    expect(sidekickFilesFailureText({ code: "SIDEKICK_FS_OUTSIDE_ROOTS", message: "Documents, Projects" })).toContain(
      "(Documents, Projects)",
    );
    expect(sidekickFilesFailureText({ code: "SIDEKICK_FS_OUTSIDE_ROOTS" })).toContain("(none advertised)");
  });

  it("names the read-only root, and asks for the grant rather than the mode", () => {
    expect(sidekickFilesFailureText({ code: "SIDEKICK_FS_READ_ONLY", root: "Projects" })).toBe(
      "Projects is read-only; ask the user to change the grant",
    );
    expect(sidekickFilesFailureText({ code: "SIDEKICK_FS_READ_ONLY", message: "Projects" })).toBe(
      "that folder is read-only (Projects); ask the user to change the grant",
    );
  });

  it("says the config file and the sudo command on a Linux node, and keeps the desktop words elsewhere", () => {
    const outside = { code: "SIDEKICK_FS_OUTSIDE_ROOTS", roots: "Documents rw" };
    expect(sidekickFilesFailureText({ ...outside, platform: "linux" })).toBe(
      'that path is outside the folders the user granted (Documents rw); ask whoever administers this computer to grant a folder with a [[folder]] entry in /etc/sidekick/access.toml (a path and an access of "r" or "rw"), or to set Full access with "sudo sidekick access full"',
    );
    expect(sidekickFilesFailureText({ code: "SIDEKICK_FS_READ_ONLY", root: "Projects", platform: "linux" })).toBe(
      'Projects is read-only; ask whoever administers this computer to set access = "rw" on its [[folder]] entry in /etc/sidekick/access.toml',
    );
    // Windows and macOS are exactly what they were.
    for (const platform of ["win32", "darwin", undefined]) {
      expect(sidekickFilesFailureText({ ...outside, platform })).toBe(
        "that path is outside the folders the user granted (Documents rw); ask the user to add it on the connection page",
      );
      expect(sidekickFilesFailureText({ code: "SIDEKICK_FS_READ_ONLY", root: "Projects", platform })).toBe(
        "Projects is read-only; ask the user to change the grant",
      );
    }
  });

  it("gives the Linux words on both the payload and the thrown-error path, with the same code", () => {
    const fromPayload = sidekickFilesPayloadFailure(
      { ok: false, error: { code: "SIDEKICK_FS_OUTSIDE_ROOTS", message: "nope", details: { roots: ["Documents"] } } },
      undefined,
      undefined,
      undefined,
      "linux",
    );
    const fromMessage = sidekickFilesMessageFailure(
      "node.invoke failed: SIDEKICK_FS_OUTSIDE_ROOTS",
      undefined,
      undefined,
      "Documents rw",
      "linux",
    );
    expect(fromPayload).toContain("/etc/sidekick/access.toml");
    expect(fromMessage).toContain("/etc/sidekick/access.toml");
    expect(fromPayload).not.toContain("connection page");
    expect(fromMessage).not.toContain("connection page");
  });

  it("keeps the Linux file sentences clear of every word an older runtime retries on", () => {
    const codes = ["SIDEKICK_FS_OUTSIDE_ROOTS", "SIDEKICK_FS_READ_ONLY"];
    for (const code of codes) {
      for (const input of [{ roots: "Documents rw" }, { root: "Projects" }, { message: "Projects" }, {}]) {
        const sentence = sidekickFilesFailureText({ code, platform: "linux", ...input }) ?? "";
        expect(sentence).not.toBe("");
        expect(classifyToolError(sentence)?.kind, sentence).not.toBe("transient");
        expect(sentence.toLowerCase()).not.toMatch(
          /rate ?limit|overloaded|timed out|timeout|temporarily|try again|econnreset|socket hang up|connection (reset|closed|refused|aborted)/,
        );
      }
    }
  });

  it("sends a missing path to a listing and an oversized read to a smaller range", () => {
    expect(sidekickFilesFailureText({ code: "SIDEKICK_FS_NOT_FOUND", message: "no such file" })).toBe(
      "there is nothing at that path (no such file); list the folder it should be in and read the name from what comes back",
    );
    expect(sidekickFilesFailureText({ code: "SIDEKICK_FS_TOO_LARGE" })).toBe(
      "that read is more than the computer will send in one call; read a smaller range with offset/maxBytes",
    );
  });

  it("keeps the two refusals apart: a mode too low, and a box not ticked", () => {
    expect(
      sidekickFilesFailureText({ code: "SIDEKICK_MODE_REFUSED", mode: "Observe only", needs: "Change things" }),
    ).toBe(
      "the user's Sidekick is in Observe only; this needs Change things or higher; ask the user to raise it, do not retry",
    );
    // The mode is already right and the box is not ticked, so the answer is
    // the box: sending somebody to the mode picker here is a loop.
    expect(sidekickFilesFailureText({ code: "SIDEKICK_TOOL_NOT_GRANTED", tool: "files", mode: "Change things" })).toBe(
      "Sidekick on this computer does not have Files ticked; ask the user to tick Files on the connection page, do not retry",
    );
  });

  it("says nothing about an error that is not a Sidekick refusal", () => {
    expect(sidekickFilesFailureText({ code: "ENOENT" })).toBeNull();
    expect(sidekickFilesFailureText({})).toBeNull();
  });
});

describe("sidekickFilesPayloadFailure and sidekickFilesMessageFailure", () => {
  it("reads the same refusal out of a payload and out of a thrown error", () => {
    const fromPayload = sidekickFilesPayloadFailure(
      { ok: false, error: { code: "SIDEKICK_FS_OUTSIDE_ROOTS" } },
      "Change things",
      "Observe only",
      "Documents rw",
    );
    expect(fromPayload).toContain("(Documents rw)");
    expect(sidekickFilesMessageFailure("node.invoke failed: SIDEKICK_FS_TOO_LARGE")).toContain(
      "read a smaller range with offset/maxBytes",
    );
  });

  // The refusal carries the label by the contract; the object form is read too,
  // because one reader for "a root, however it arrives" is what stops this
  // sentence falling back to "that folder" the day the shapes converge.
  it("names the read-only folder whether details.root is a label or a grant", () => {
    expect(
      sidekickFilesPayloadFailure({
        ok: false,
        error: { code: "SIDEKICK_FS_READ_ONLY", details: { root: { label: "Projects", access: "r" } } },
      }),
    ).toBe("Projects is read-only; ask the user to change the grant");
  });

  it("takes the root and the roots out of details, not out of the prose", () => {
    expect(
      sidekickFilesPayloadFailure({
        ok: false,
        error: { code: "SIDEKICK_FS_READ_ONLY", details: { root: "Projects" } },
      }),
    ).toBe("Projects is read-only; ask the user to change the grant");
    // details.roots is the computer's own answer, and it beats the caps the
    // gateway holds, which can be a reconnect behind it.
    expect(
      sidekickFilesPayloadFailure(
        { ok: false, error: { code: "SIDEKICK_FS_OUTSIDE_ROOTS", details: { roots: ["Documents", "Projects"] } } },
        undefined,
        undefined,
        "Documents rw",
      ),
    ).toContain("(Documents, Projects)");
    expect(readRefusalRoots("Documents, Projects")).toBe("Documents, Projects");
    expect(readRefusalRoots([])).toBeUndefined();
    expect(readRefusalRoots(undefined)).toBeUndefined();
  });

  it("names the tool an unticked box refused, from the same details", () => {
    expect(
      sidekickFilesPayloadFailure({
        ok: false,
        error: { code: "SIDEKICK_TOOL_NOT_GRANTED", details: { tool: "files" } },
      }),
    ).toContain("ask the user to tick Files on the connection page");
  });

  it("stays quiet on a result that worked", () => {
    expect(sidekickFilesPayloadFailure({ ok: true, error: { code: "SIDEKICK_FS_NOT_FOUND" } })).toBeNull();
    expect(sidekickFilesPayloadFailure({ path: "/tmp/a" })).toBeNull();
    expect(sidekickFilesMessageFailure("connection closed")).toBeNull();
  });
});
