import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { NEW_ENGRAM_SPACE_WRITE_MARKER } from "../../runtime/src/knowledge/memory-system-scaffold.js";
import { MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY } from "../../runtime/src/memory-spaces/provider.js";
import type { MemorySystemRow } from "../../runtime/src/knowledge/memory-systems.js";
import {
  __testing,
  countInboxFiles,
  memorySystemPendingWork,
  pendingWorkSnapshot,
  readOptionalMemorySystemSleepNotes,
  readOptionalMemorySystemSleepRecall,
  readSettings,
  readSettingsForSleep,
  zonePolicyForPath,
} from "../../runtime/src/knowledge/memory-systems.js";

const roots: string[] = [];

function createSystemRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "memory-zone-pending-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, "system"), { recursive: true });
  fs.mkdirSync(path.join(root, "memory", "inbox"), { recursive: true });
  fs.writeFileSync(path.join(root, "READ.md"), "# Read routes\n");
  fs.writeFileSync(path.join(root, "WRITE.md"), "# Write routes\n");
  return root;
}

function rowFor(systemRoot: string): MemorySystemRow {
  return {
    system_root: systemRoot,
    is_legacy_engram: false,
  } as MemorySystemRow;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("Memory Space nested organize-once zones", () => {
  it("scans only the exact nested zone and reads its own manifest", () => {
    const root = createSystemRoot();
    const memoryRoot = path.join(root, "memory");
    fs.mkdirSync(path.join(memoryRoot, "user", "travel"), { recursive: true });
    fs.mkdirSync(path.join(memoryRoot, "user", "legal"), { recursive: true });
    fs.writeFileSync(path.join(memoryRoot, "user", "travel", "filed.md"), "filed\n");
    fs.writeFileSync(path.join(memoryRoot, "user", "travel", "fresh.md"), "fresh\n");
    fs.writeFileSync(path.join(memoryRoot, "user", "legal", "contract.md"), "legal\n");
    fs.writeFileSync(
      path.join(memoryRoot, "user", ".organized.json"),
      JSON.stringify(["user/travel/fresh.md"]),
    );
    fs.writeFileSync(
      path.join(memoryRoot, "user", "travel", ".organized.json"),
      JSON.stringify(["user/travel/filed.md"]),
    );
    fs.writeFileSync(
      path.join(root, "system", "settings.json"),
      JSON.stringify({
        zones: [{ path: "user/travel", policy: "organize-once" }],
      }),
    );

    const pending = memorySystemPendingWork(rowFor(root));
    expect(pending.hasWork).toBe(true);
    expect(pending.organizeOnce).toEqual([
      {
        zone: "user/travel",
        newFiles: ["user/travel/fresh.md"],
      },
    ]);
  });

  it("drops traversal zones while retaining a valid nested sibling", () => {
    const root = createSystemRoot();
    fs.writeFileSync(
      path.join(root, "system", "settings.json"),
      JSON.stringify({
        zones: [
          { path: "../outside", policy: "organize-once" },
          { path: "user/travel/", policy: "organize-once" },
        ],
      }),
    );

    expect(readSettings(root).zones).toEqual([{ path: "user/travel", policy: "organize-once" }]);
    expect(() => readSettingsForSleep(root)).toThrow("engram_sleep_zones_invalid");
  });

  it("rejects malformed or ambiguous sleep zone maps but permits deterministic nesting", () => {
    const root = createSystemRoot();
    const settingsPath = path.join(root, "system", "settings.json");

    fs.writeFileSync(settingsPath, "not json");
    expect(() => readSettingsForSleep(root)).toThrow("engram_sleep_settings_invalid_json");

    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        zones: [
          { path: "user", policy: "organize-once" },
          { path: "USER", policy: "curated" },
        ],
      }),
    );
    expect(() => readSettingsForSleep(root)).toThrow("engram_sleep_zones_ambiguous");

    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        zones: [
          { path: "archive", policy: "untouched" },
          { path: "archive/reopened", policy: "curated" },
        ],
      }),
    );
    expect(() => readSettingsForSleep(root)).toThrow("engram_sleep_zones_ambiguous");

    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        zones: [
          { path: "user", policy: "organize-once" },
          { path: "user/travel", policy: "curated" },
          { path: "user/travel/external", policy: "untouched" },
        ],
      }),
    );
    expect(readSettingsForSleep(root).zones).toHaveLength(3);
  });

  it("treats missing optional folders as empty but rejects an invalid inbox", () => {
    const root = createSystemRoot();
    const inbox = path.join(root, "memory", "inbox");
    fs.rmSync(inbox, { recursive: true });
    expect(memorySystemPendingWork(rowFor(root))).toMatchObject({
      hasWork: false,
      inboxEntries: [],
      organizeOnce: [],
    });

    fs.writeFileSync(inbox, "not a directory\n");
    expect(() => memorySystemPendingWork(rowFor(root))).toThrow("engram_pending_inbox_unsafe");
  });

  it("exposes the first-sleep marker as durable pending work even with an empty inbox", () => {
    const root = createSystemRoot();
    fs.writeFileSync(
      path.join(root, "WRITE.md"),
      `${NEW_ENGRAM_SPACE_WRITE_MARKER}\n\n# Writing\n`,
    );

    expect(memorySystemPendingWork(rowFor(root))).toMatchObject({
      hasWork: true,
      inboxEntries: [],
      organizeOnce: [],
      cleanupDue: true,
    });
    expect(pendingWorkSnapshot(memorySystemPendingWork(rowFor(root)))).toEqual([
      MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY,
    ]);
  });

  it("captures exact physical UTF-8 byte sizes without changing name-based pending keys", () => {
    const root = createSystemRoot();
    const content = "Résumé and 🧠\n";
    fs.writeFileSync(path.join(root, "memory", "inbox", "unicode.md"), content, "utf8");

    const pending = memorySystemPendingWork(rowFor(root));

    expect(pending.inboxEntries).toEqual([
      { name: "unicode.md", sizeBytes: Buffer.byteLength(content, "utf8") },
    ]);
    expect(pendingWorkSnapshot(pending)).toEqual(["inbox:unicode.md"]);
  });

  it("fails closed when final inbox metadata disappears, errors, changes type or is unsafe", () => {
    const entry = (readStat: Parameters<typeof __testing.snapshotPendingInboxEntry>[2]) =>
      __testing.snapshotPendingInboxEntry("validated.md", "validated.md", readStat);
    const regular = {
      isFile: () => true,
      isSymbolicLink: () => false,
      size: 12,
    };

    expect(() =>
      entry(() => {
        throw Object.assign(new Error("gone"), { code: "ENOENT" });
      }),
    ).toThrow("engram_pending_inbox_entry_unreadable:validated.md");
    expect(() =>
      entry(() => {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      }),
    ).toThrow("engram_pending_inbox_entry_unreadable:validated.md");
    expect(() => entry(() => ({ ...regular, isFile: () => false }))).toThrow(
      "engram_pending_inbox_entry_unsafe:validated.md",
    );
    expect(() => entry(() => ({ ...regular, isSymbolicLink: () => true }))).toThrow(
      "engram_pending_inbox_entry_unsafe:validated.md",
    );
    expect(() => entry(() => ({ ...regular, size: Number.MAX_SAFE_INTEGER + 1 }))).toThrow(
      "engram_pending_inbox_entry_unreadable:validated.md",
    );
  });

  it("counts a dropped document of any type as pending work, not only Markdown (#788)", () => {
    const root = createSystemRoot();
    const inbox = path.join(root, "memory", "inbox");
    fs.writeFileSync(path.join(inbox, "report.pdf"), Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d]));

    const alone = memorySystemPendingWork(rowFor(root));
    expect(alone.hasWork).toBe(true);
    expect(alone.inboxEntries).toEqual([{ name: "report.pdf", sizeBytes: 5 }]);
    expect(pendingWorkSnapshot(alone)).toEqual(["inbox:report.pdf"]);

    fs.writeFileSync(path.join(inbox, "export.zip"), "zip\n");
    fs.writeFileSync(path.join(inbox, "note.md"), "note\n");
    fs.writeFileSync(path.join(inbox, ".DS_Store"), "finder\n");
    fs.mkdirSync(path.join(inbox, "attachments"));

    const mixed = memorySystemPendingWork(rowFor(root));
    expect(mixed.inboxEntries.map((entry) => entry.name)).toEqual([
      "export.zip",
      "note.md",
      "report.pdf",
    ]);
    expect(mixed.inboxFiles).toBe(3);
    expect(countInboxFiles(rowFor(root))).toBe(3);
  });

  it("rejects a symlinked document in the inbox whatever its type (#788)", () => {
    const root = createSystemRoot();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "memory-zone-outside-"));
    roots.push(outside);
    const outsideFile = path.join(outside, "secret.pdf");
    fs.writeFileSync(outsideFile, "outside\n");
    fs.symlinkSync(outsideFile, path.join(root, "memory", "inbox", "linked.pdf"), "file");

    expect(() => memorySystemPendingWork(rowFor(root))).toThrow(
      "engram_pending_inbox_entry_unsafe:linked.pdf",
    );
  });

  it("rejects a direct Markdown directory as an unsafe inbox entry", () => {
    const root = createSystemRoot();
    fs.mkdirSync(path.join(root, "memory", "inbox", "directory.md"));

    expect(() => memorySystemPendingWork(rowFor(root))).toThrow(
      "engram_pending_inbox_entry_unsafe:directory.md",
    );
  });

  it("rejects a symlinked inbox and a symlinked direct Markdown entry", () => {
    const root = createSystemRoot();
    const inbox = path.join(root, "memory", "inbox");
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "memory-zone-outside-"));
    roots.push(outside);
    fs.rmSync(inbox, { recursive: true });
    fs.symlinkSync(outside, inbox, "junction");
    expect(() => memorySystemPendingWork(rowFor(root))).toThrow("engram_pending_inbox_unsafe");

    fs.rmSync(inbox);
    fs.mkdirSync(inbox);
    const outsideNote = path.join(outside, "outside.md");
    fs.writeFileSync(outsideNote, "outside\n");
    fs.symlinkSync(outsideNote, path.join(inbox, "linked.md"), "file");
    expect(() => memorySystemPendingWork(rowFor(root))).toThrow(
      "engram_pending_inbox_entry_unsafe:linked.md",
    );
  });

  it("rejects unsafe organize-once roots and malformed manifests", () => {
    const root = createSystemRoot();
    const userZone = path.join(root, "memory", "user");
    fs.writeFileSync(
      path.join(root, "system", "settings.json"),
      JSON.stringify({ zones: [{ path: "user", policy: "organize-once" }] }),
    );
    fs.writeFileSync(userZone, "not a directory\n");
    expect(() => memorySystemPendingWork(rowFor(root))).toThrow("engram_pending_zone_unsafe:user");

    fs.rmSync(userZone);
    fs.mkdirSync(userZone);
    fs.writeFileSync(path.join(userZone, "fresh.md"), "fresh\n");
    fs.writeFileSync(path.join(userZone, ".organized.json"), "not json");
    expect(() => memorySystemPendingWork(rowFor(root))).toThrow(
      "engram_pending_manifest_invalid:user",
    );

    fs.rmSync(userZone, { recursive: true });
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "memory-zone-outside-"));
    roots.push(outside);
    fs.symlinkSync(outside, userZone, "junction");
    expect(() => memorySystemPendingWork(rowFor(root))).toThrow("engram_pending_zone_unsafe:user");
  });

  it("validates both Memory Space contracts before reporting pending work", () => {
    const root = createSystemRoot();
    fs.rmSync(path.join(root, "WRITE.md"));
    expect(() => memorySystemPendingWork(rowFor(root))).toThrow(
      "engram_sleep_contract_missing:WRITE.md",
    );

    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "memory-contract-outside-"));
    roots.push(outside);
    const outsideRead = path.join(outside, "READ.md");
    fs.writeFileSync(outsideRead, "outside\n");
    fs.rmSync(path.join(root, "READ.md"));
    fs.symlinkSync(outsideRead, path.join(root, "READ.md"), "file");
    expect(() => memorySystemPendingWork(rowFor(root))).toThrow(
      "engram_sleep_contract_unsafe:READ.md",
    );
  });

  it("reads optional Engram notes safely", () => {
    const root = createSystemRoot();
    expect(readOptionalMemorySystemSleepNotes(root)).toBeNull();

    fs.writeFileSync(path.join(root, "NOTES.md"), "# Engram notes\n");
    expect(readOptionalMemorySystemSleepNotes(root)).toBe("# Engram notes\n");

    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "memory-notes-outside-"));
    roots.push(outside);
    fs.rmSync(path.join(root, "NOTES.md"));
    fs.writeFileSync(path.join(outside, "NOTES.md"), "outside\n");
    fs.symlinkSync(path.join(outside, "NOTES.md"), path.join(root, "NOTES.md"), "file");
    expect(() => readOptionalMemorySystemSleepNotes(root)).toThrow(
      "engram_sleep_contract_unsafe:NOTES.md",
    );
  });

  it("reads the optional recall index safely", () => {
    const root = createSystemRoot();
    expect(readOptionalMemorySystemSleepRecall(root)).toBeNull();

    fs.writeFileSync(path.join(root, "RECALL.md"), "# Recall\n");
    expect(readOptionalMemorySystemSleepRecall(root)).toBe("# Recall\n");

    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "memory-recall-outside-"));
    roots.push(outside);
    fs.rmSync(path.join(root, "RECALL.md"));
    fs.writeFileSync(path.join(outside, "RECALL.md"), "outside\n");
    fs.symlinkSync(path.join(outside, "RECALL.md"), path.join(root, "RECALL.md"), "file");
    expect(() => readOptionalMemorySystemSleepRecall(root)).toThrow(
      "engram_sleep_contract_unsafe:RECALL.md",
    );
  });

  it("uses the longest configured zone path and treats mounts as untouched", () => {
    const settings = {
      ...readSettings(createSystemRoot()),
      zones: [
        { path: "user", policy: "organize-once" as const },
        { path: "user/travel", policy: "curated" as const },
        {
          path: "user/travel/external",
          policy: "curated" as const,
          mount: "drive:test",
        },
      ],
    };

    expect(zonePolicyForPath(settings, "user/file.md")).toBe("organize-once");
    expect(zonePolicyForPath(settings, "user/travel/plan.md")).toBe("curated");
    expect(zonePolicyForPath(settings, "/user/travel/external/file.md")).toBe("untouched");
    expect(zonePolicyForPath(settings, "userland/file.md")).toBeNull();
  });

  it("assigns each pending file only to its deepest configured zone", () => {
    const root = createSystemRoot();
    const memoryRoot = path.join(root, "memory");
    for (const directory of ["user", "user/travel", "user/legal", "user/projects"]) {
      fs.mkdirSync(path.join(memoryRoot, ...directory.split("/")), { recursive: true });
    }
    fs.writeFileSync(path.join(memoryRoot, "user", "direct.md"), "parent\n");
    fs.writeFileSync(path.join(memoryRoot, "user", "travel", "private.md"), "untouched\n");
    fs.writeFileSync(path.join(memoryRoot, "user", "legal", "reference.md"), "sharded\n");
    fs.writeFileSync(path.join(memoryRoot, "user", "projects", "fresh.md"), "nested\n");
    fs.writeFileSync(
      path.join(root, "system", "settings.json"),
      JSON.stringify({
        zones: [
          { path: "user", policy: "organize-once" },
          { path: "user/travel", policy: "curated", mount: "drive:test" },
          { path: "user/legal", policy: "sharded" },
          { path: "user/projects", policy: "organize-once" },
        ],
      }),
    );

    expect(memorySystemPendingWork(rowFor(root)).organizeOnce).toEqual([
      { zone: "user", newFiles: ["user/direct.md"] },
      { zone: "user/projects", newFiles: ["user/projects/fresh.md"] },
    ]);
  });

  it("prunes frozen nested Memory Space roots before traversing organize-once work", () => {
    const root = createSystemRoot();
    const memoryRoot = path.join(root, "memory");
    fs.mkdirSync(path.join(memoryRoot, "user", "nested", "deep"), { recursive: true });
    fs.writeFileSync(path.join(memoryRoot, "user", "direct.md"), "parent\n");
    fs.writeFileSync(path.join(memoryRoot, "user", "nested", "deep", "private.md"), "child\n");
    fs.writeFileSync(
      path.join(root, "system", "settings.json"),
      JSON.stringify({ zones: [{ path: "user", policy: "organize-once" }] }),
    );

    expect(memorySystemPendingWork(rowFor(root), ["memory/user/nested"]).organizeOnce).toEqual([
      { zone: "user", newFiles: ["user/direct.md"] },
    ]);
  });
});
