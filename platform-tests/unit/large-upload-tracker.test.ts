import { afterEach, describe, expect, it, vi } from "vitest";

import {
  base64ByteLength,
  clearLargeUploads,
  getPendingLargeUploadsForDir,
  hasPendingLargeUploads,
  isArchivePath,
  maybeRecordUpload,
  renderLargeUploadSection,
} from "../../runtime/src/workspaces/large-upload-tracker.js";

/**
 * The bridge between an upload that arrives in the runtime and the agent that
 * finds out about it on its next turn, pinned before it moves.
 *
 * Everything here is a threshold or a sweep, and both fail silently in the
 * direction that matters: a threshold that drifts up means a 200 MB archive
 * lands and the agent is never told, and a TTL sweep that stops running means
 * the prompt carries a stale UPLOADED_FILES block for the rest of the session.
 * Neither raises anything. So each rule is pinned from both sides -- the size
 * that records and the size that does not, the entry that survives the sweep
 * and the one that does not -- and the rendered block is pinned as bytes,
 * because it is prompt text and the prompt cache notices a byte.
 *
 * The store is process-wide by design (see the module header), so every test
 * here clears the workspace ids it used.
 */

const CLEAN_UP: string[] = [];

/** A workspace id nothing else in this file uses, cleared after the test. */
function workspaceId(label: string): string {
  const id = `ws-${label}`;
  CLEAN_UP.push(id);
  return id;
}

afterEach(() => {
  vi.useRealTimers();
  delete process.env.LARGE_UPLOAD_THRESHOLD_BYTES;
  while (CLEAN_UP.length > 0) {
    clearLargeUploads(CLEAN_UP.pop()!);
  }
  expect(hasPendingLargeUploads(), "a test leaked tracked uploads").toBe(false);
});

const PLAIN_FLOOR = 25 * 1024 * 1024;

describe("isArchivePath", () => {
  it("recognises the archive extensions by the FINAL extension only", () => {
    for (const name of [
      "bundle.zip",
      "bundle.tar",
      "bundle.tar.gz",
      "bundle.tgz",
      "bundle.7z",
      "bundle.rar",
      "bundle.zst",
      "disk.iso",
      "deep/folder/bundle.xz",
    ]) {
      expect(isArchivePath(name), name).toBe(true);
    }
    for (const name of [
      "report.pdf",
      "photo.png",
      // A zip that was renamed to a document is treated as the document it
      // claims to be: the LAST extension decides.
      "bundle.zip.txt",
      "README",
      "folder.zip/notes.txt",
    ]) {
      expect(isArchivePath(name), name).toBe(false);
    }
  });

  it("is case-insensitive, because uploads come from desktops", () => {
    expect(isArchivePath("BACKUP.ZIP")).toBe(true);
    expect(isArchivePath("Backup.TaR.Gz")).toBe(true);
  });
});

describe("base64ByteLength", () => {
  it("agrees with an actual decode across every padding shape", () => {
    for (let size = 0; size <= 64; size += 1) {
      const payload = Buffer.alloc(size, 0xab);
      const encoded = payload.toString("base64");
      expect(base64ByteLength(encoded), `${size} bytes`).toBe(size);
    }
  });

  it("answers zero for an empty payload without allocating", () => {
    expect(base64ByteLength("")).toBe(0);
  });
});

describe("maybeRecordUpload decides what is worth telling the agent about", () => {
  it("records a plain file at the 25 MB floor and not a byte below it", () => {
    const id = workspaceId("floor");

    expect(
      maybeRecordUpload({
        workspaceId: id,
        workspaceRoot: "/srv/workspaces/floor",
        path: "notes.pdf",
        sizeBytes: PLAIN_FLOOR - 1,
      }),
    ).toBe(false);
    expect(hasPendingLargeUploads()).toBe(false);

    expect(
      maybeRecordUpload({
        workspaceId: id,
        workspaceRoot: "/srv/workspaces/floor",
        path: "notes.pdf",
        sizeBytes: PLAIN_FLOOR,
      }),
    ).toBe(true);
    expect(getPendingLargeUploadsForDir("/srv/workspaces/floor")).toHaveLength(1);
  });

  it("records an archive at ANY size, which is the whole point of the archive floor", () => {
    const id = workspaceId("archive");

    expect(
      maybeRecordUpload({
        workspaceId: id,
        workspaceRoot: "/srv/workspaces/archive",
        path: "inbox/tiny.zip",
        sizeBytes: 0,
      }),
    ).toBe(true);

    const [item] = getPendingLargeUploadsForDir("/srv/workspaces/archive");
    expect(item.isArchive).toBe(true);
    expect(item.path).toBe("inbox/tiny.zip");
    expect(item.sizeBytes).toBe(0);
  });

  it("honours LARGE_UPLOAD_THRESHOLD_BYTES for plain files", () => {
    const id = workspaceId("override");
    process.env.LARGE_UPLOAD_THRESHOLD_BYTES = "100";

    expect(
      maybeRecordUpload({
        workspaceId: id,
        workspaceRoot: "/srv/workspaces/override",
        path: "small.pdf",
        sizeBytes: 99,
      }),
    ).toBe(false);
    expect(
      maybeRecordUpload({
        workspaceId: id,
        workspaceRoot: "/srv/workspaces/override",
        path: "small.pdf",
        sizeBytes: 100,
      }),
    ).toBe(true);
  });

  it("falls back to the default floor for a malformed override rather than to zero", () => {
    // A zero or negative threshold would record every upload and put an
    // UPLOADED_FILES block in front of the agent for a one-line text file.
    for (const raw of ["", "nonsense", "0", "-5", "  "]) {
      const id = workspaceId(`bad-${raw.trim() || "empty"}`);
      process.env.LARGE_UPLOAD_THRESHOLD_BYTES = raw;

      expect(
        maybeRecordUpload({
          workspaceId: id,
          workspaceRoot: "/srv/workspaces/bad",
          path: "small.pdf",
          sizeBytes: 1024,
        }),
        `override ${JSON.stringify(raw)}`,
      ).toBe(false);
      expect(
        maybeRecordUpload({
          workspaceId: id,
          workspaceRoot: "/srv/workspaces/bad",
          path: "big.pdf",
          sizeBytes: PLAIN_FLOOR,
        }),
        `override ${JSON.stringify(raw)}`,
      ).toBe(true);
    }
  });

  it("refuses an incomplete record, and records the same upload once it is complete", () => {
    const id = workspaceId("incomplete");
    const complete = {
      workspaceId: id,
      workspaceRoot: "/srv/workspaces/incomplete",
      path: "bundle.zip",
      sizeBytes: 10,
    };

    expect(maybeRecordUpload({ ...complete, workspaceId: "" })).toBe(false);
    expect(maybeRecordUpload({ ...complete, workspaceRoot: "" })).toBe(false);
    expect(maybeRecordUpload({ ...complete, path: "" })).toBe(false);
    expect(hasPendingLargeUploads()).toBe(false);

    // The control: the same call with all three present does record, so the
    // three refusals above are the missing field and not a dead tracker.
    expect(maybeRecordUpload(complete)).toBe(true);
    expect(hasPendingLargeUploads()).toBe(true);
  });

  it("replaces an earlier record of the same path instead of listing it twice", () => {
    const id = workspaceId("reupload");
    const base = {
      workspaceId: id,
      workspaceRoot: "/srv/workspaces/reupload",
      path: "bundle.zip",
    };

    maybeRecordUpload({ ...base, sizeBytes: 10 });
    maybeRecordUpload({ ...base, sizeBytes: 20 });

    const pending = getPendingLargeUploadsForDir("/srv/workspaces/reupload");
    expect(pending).toHaveLength(1);
    expect(pending[0].sizeBytes).toBe(20);
  });

  it("keeps only the five newest uploads per workspace, so the prompt cannot bloat", () => {
    const id = workspaceId("cap");
    for (let index = 0; index < 8; index += 1) {
      maybeRecordUpload({
        workspaceId: id,
        workspaceRoot: "/srv/workspaces/cap",
        path: `bundle-${index}.zip`,
        sizeBytes: index,
      });
    }

    const pending = getPendingLargeUploadsForDir("/srv/workspaces/cap");
    expect(pending).toHaveLength(5);
    expect(pending.map((item) => item.path).toSorted()).toEqual([
      "bundle-3.zip",
      "bundle-4.zip",
      "bundle-5.zip",
      "bundle-6.zip",
      "bundle-7.zip",
    ]);
  });
});

describe("getPendingLargeUploadsForDir matches by path, not by workspace id", () => {
  it("matches an equal root, a root inside the agent directory, and the reverse", () => {
    const id = workspaceId("relation");
    for (const [label, root] of [
      ["equal", "/srv/workspaces/relation"],
      ["below", "/srv/workspaces/relation/inbox/deep"],
      ["above", "/srv"],
    ] as const) {
      clearLargeUploads(id);
      maybeRecordUpload({
        workspaceId: id,
        workspaceRoot: root,
        path: "bundle.zip",
        sizeBytes: 1,
      });
      expect(
        getPendingLargeUploadsForDir("/srv/workspaces/relation"),
        `root ${label}`,
      ).toHaveLength(1);
    }
  });

  it("does not match a sibling whose name merely starts the same way", () => {
    const id = workspaceId("sibling");
    maybeRecordUpload({
      workspaceId: id,
      workspaceRoot: "/srv/workspaces/relation-archive",
      path: "bundle.zip",
      sizeBytes: 1,
    });

    expect(getPendingLargeUploadsForDir("/srv/workspaces/relation")).toEqual([]);
    // The control: the workspace it really belongs to still sees it.
    expect(getPendingLargeUploadsForDir("/srv/workspaces/relation-archive")).toHaveLength(1);
  });

  it("normalises a trailing separator on either side before comparing", () => {
    const id = workspaceId("trailing");
    maybeRecordUpload({
      workspaceId: id,
      workspaceRoot: "/srv/workspaces/trailing/",
      path: "bundle.zip",
      sizeBytes: 1,
    });

    expect(getPendingLargeUploadsForDir("/srv/workspaces/trailing//")).toHaveLength(1);
  });

  it("answers nothing when the caller has no directory", () => {
    const id = workspaceId("nodir");
    maybeRecordUpload({
      workspaceId: id,
      workspaceRoot: "/srv/workspaces/nodir",
      path: "bundle.zip",
      sizeBytes: 1,
    });

    expect(getPendingLargeUploadsForDir(undefined)).toEqual([]);
  });

  it("sweeps entries older than thirty minutes and forgets the workspace with them", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-29T09:00:00Z"));
    const stale = workspaceId("stale");
    const fresh = workspaceId("fresh");
    maybeRecordUpload({
      workspaceId: stale,
      workspaceRoot: "/srv/workspaces/stale",
      path: "old.zip",
      sizeBytes: 1,
    });

    vi.setSystemTime(new Date("2026-08-29T09:29:59Z"));
    expect(getPendingLargeUploadsForDir("/srv/workspaces/stale"), "still fresh").toHaveLength(1);

    vi.setSystemTime(new Date("2026-08-29T09:30:01Z"));
    maybeRecordUpload({
      workspaceId: fresh,
      workspaceRoot: "/srv/workspaces/fresh",
      path: "new.zip",
      sizeBytes: 1,
    });

    expect(getPendingLargeUploadsForDir("/srv/workspaces/stale")).toEqual([]);
    // The sweep is a side effect of the read, and it drops the whole workspace
    // key once nothing under it is fresh.
    expect(getPendingLargeUploadsForDir("/srv/workspaces/fresh")).toHaveLength(1);
  });

  it("returns the newest first and never more than five across workspaces", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-29T09:00:00Z"));
    for (let index = 0; index < 4; index += 1) {
      const id = workspaceId(`spread-${index}`);
      vi.setSystemTime(new Date(Date.parse("2026-08-29T09:00:00Z") + index * 1_000));
      maybeRecordUpload({
        workspaceId: id,
        workspaceRoot: `/srv/workspaces/spread/${index}`,
        path: `bundle-${index}.zip`,
        sizeBytes: 1,
      });
      maybeRecordUpload({
        workspaceId: id,
        workspaceRoot: `/srv/workspaces/spread/${index}`,
        path: `other-${index}.zip`,
        sizeBytes: 1,
      });
    }

    const pending = getPendingLargeUploadsForDir("/srv/workspaces/spread");

    expect(pending).toHaveLength(5);
    expect(pending.map((item) => item.recordedAt).toSorted((a, b) => b - a)).toEqual(
      pending.map((item) => item.recordedAt),
    );
    expect(pending[0].path).toMatch(/-3\.zip$/);
  });
});

describe("hasPendingLargeUploads and clearLargeUploads", () => {
  it("is the cheap short-circuit: true while a key exists, even if its entries have expired", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-29T09:00:00Z"));
    const id = workspaceId("shortcircuit");
    expect(hasPendingLargeUploads()).toBe(false);

    maybeRecordUpload({
      workspaceId: id,
      workspaceRoot: "/srv/workspaces/shortcircuit",
      path: "bundle.zip",
      sizeBytes: 1,
    });
    expect(hasPendingLargeUploads()).toBe(true);

    // Expiry does not run on a timer: the key stays until a read sweeps it, so
    // the hook pays one map lookup and then finds nothing to render.
    vi.setSystemTime(new Date("2026-08-29T10:00:00Z"));
    expect(hasPendingLargeUploads()).toBe(true);
    expect(getPendingLargeUploadsForDir("/srv/workspaces/shortcircuit")).toEqual([]);
    expect(hasPendingLargeUploads()).toBe(false);
  });

  it("drops one workspace and leaves the others alone", () => {
    const kept = workspaceId("kept");
    const dropped = workspaceId("dropped");
    for (const [id, root] of [
      [kept, "/srv/workspaces/kept"],
      [dropped, "/srv/workspaces/dropped"],
    ] as const) {
      maybeRecordUpload({ workspaceId: id, workspaceRoot: root, path: "b.zip", sizeBytes: 1 });
    }

    clearLargeUploads(dropped);

    expect(getPendingLargeUploadsForDir("/srv/workspaces/dropped")).toEqual([]);
    expect(getPendingLargeUploadsForDir("/srv/workspaces/kept")).toHaveLength(1);
  });
});

describe("renderLargeUploadSection is prompt text", () => {
  const items = [
    {
      path: "inbox/tickets.zip",
      workspaceRoot: "/srv/workspaces/render",
      sizeBytes: 3 * 1024 * 1024,
      isArchive: true,
      recordedAt: 1,
    },
    {
      path: "notes.pdf",
      workspaceRoot: "/srv/workspaces/render",
      sizeBytes: 30 * 1024 * 1024,
      isArchive: false,
      recordedAt: 2,
    },
  ];

  it("renders nothing at all when nothing is pending", () => {
    expect(renderLargeUploadSection([])).toBe("");
    expect(renderLargeUploadSection(undefined as never)).toBe("");
  });

  // A-1125-69 (#344): a large upload no longer force-loads `attachment`, so the note says to load it, with the loader
  // the agent has (`sandbox_skills_load` for a sandboxed one), and the steps that matter either way.
  it("renders the UPLOADED_FILES block byte for byte", () => {
    expect(renderLargeUploadSection(items, { sandboxed: true })).toContain(
      "noise. If the `attachment` skill is in your list, load it with `sandbox_skills_load` and follow it. Either way:",
    );
    expect(renderLargeUploadSection(items)).toBe(
      [
        "# UPLOADED_FILES",
        "",
        "Someone just uploaded the file(s) below. This is the start of a task, not",
        "noise. If the `attachment` skill is in your list, load it with `skills_load` and follow it. Either way:",
        "size it up first (do NOT blindly unpack a big archive), then work out what",
        "they want -- build a memory space / knowledge base from it, organise it,",
        "process or analyse it, or just store it. If the intent isn't already obvious",
        "from the conversation, ask with a card (`ui_show`) before doing the work.",
        "",
        "  - `inbox/tickets.zip` (3MB, archive)",
        "  - `notes.pdf` (30MB)",
      ].join("\n"),
    );
  });

  it("is stable across renders, so it does not churn the prompt cache", () => {
    expect(renderLargeUploadSection(items)).toBe(renderLargeUploadSection(items));
  });

  it("scales the size the way a human reads it", () => {
    const sizes: Array<[number, string]> = [
      [0, "0B"],
      [1023, "1023B"],
      [1024, "1KB"],
      [1024 * 1024, "1MB"],
      [1536 * 1024, "2MB"],
      [1024 ** 3, "1.0GB"],
      [Math.round(1.5 * 1024 ** 3), "1.5GB"],
    ];
    for (const [sizeBytes, rendered] of sizes) {
      expect(
        renderLargeUploadSection([
          { path: "f.bin", workspaceRoot: "/x", sizeBytes, isArchive: false, recordedAt: 1 },
        ]),
        `${sizeBytes} bytes`,
      ).toContain(`(${rendered})`);
    }
  });
});
