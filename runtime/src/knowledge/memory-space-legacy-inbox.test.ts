import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { descriptorWalkAvailable } from "./memory-space-descriptor-walk.js";
import {
  admitLegacyInboxContent,
  inspectLegacyInboxContent,
  LEGACY_INBOX_FINDING_CODE,
  LEGACY_INBOX_LEDGER_PATH,
  legacyInboxFinding,
  legacyInboxLocations,
} from "./memory-space-legacy-inbox.js";
import type { MemorySystemRow } from "./memory-systems.js";

/**
 * old tracker #900: notes left on an old inbox route beside a modern Memory
 * Space were never admitted and never reported. The shapes below are the two
 * the audit found: an agent's former Engram beside its primary Space at
 * `<workspace>/memory` (`engram/inbox`, `fold/engram/inbox`), and a Space
 * modernised in place whose old `engram/inbox` still holds notes.
 */

let workspace: string;

function write(path: string, body: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
}

function primaryRow(overrides: Partial<MemorySystemRow> = {}): MemorySystemRow {
  return {
    slug: "lena-mem",
    memory_id: "11111111-1111-4111-8111-111111111111",
    workspace_path: workspace,
    system_root: join(workspace, "memory"),
    is_legacy_engram: false,
    space_kind: "agent",
    owner_agent_id: "lena",
    ...overrides,
  } as MemorySystemRow;
}

function activeInbox(row: MemorySystemRow): string {
  return join(row.system_root, "memory", "inbox");
}

function inboxNames(row: MemorySystemRow): string[] {
  return readdirSync(activeInbox(row)).toSorted();
}

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "legacy-inbox-"));
  mkdirSync(join(workspace, "memory", "memory", "inbox"), { recursive: true });
  mkdirSync(join(workspace, "memory", "system"), { recursive: true });
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
});

describe("legacy inbox admission", () => {
  it("copies an agent's stranded Engram notes into its primary Space's inbox and keeps the originals", () => {
    const row = primaryRow();
    write(join(workspace, "engram", "inbox", "2026-07-08-client-call.md"), "call notes\n");
    write(join(workspace, "fold", "engram", "inbox", "2026-07-12-release.md"), "release notes\n");

    const report = admitLegacyInboxContent(row, [row]);

    expect(report.admitted).toEqual([
      {
        from: "engram/inbox/2026-07-08-client-call.md", // identity-scan-ok: synthetic legacy inbox test fixture
        to: "memory/memory/inbox/2026-07-08-client-call.md",
      },
      {
        from: "fold/engram/inbox/2026-07-12-release.md", // identity-scan-ok: synthetic legacy inbox test fixture
        to: "memory/memory/inbox/2026-07-12-release.md",
      },
    ]);
    expect(readFileSync(join(activeInbox(row), "2026-07-08-client-call.md"), "utf8")).toBe("call notes\n");
    expect(readFileSync(join(activeInbox(row), "2026-07-12-release.md"), "utf8")).toBe("release notes\n");
    // The originals are the rollback: untouched, where they were.
    expect(readFileSync(join(workspace, "engram", "inbox", "2026-07-08-client-call.md"), "utf8")).toBe("call notes\n");
    expect(existsSync(join(workspace, "fold", "engram", "inbox", "2026-07-12-release.md"))).toBe(true);
    // Nothing stray is left for the pending-work scan to trip over.
    expect(inboxNames(row)).toEqual(["2026-07-08-client-call.md", "2026-07-12-release.md"]);
    expect(legacyInboxFinding(row, report)).toBeNull();
  });

  it("never admits the same original twice, even after Engram consolidated and removed the copy", () => {
    const row = primaryRow();
    write(join(workspace, "engram", "inbox", "note.md"), "one\n");
    admitLegacyInboxContent(row, [row]);
    rmSync(join(activeInbox(row), "note.md"));

    const again = admitLegacyInboxContent(row, [row]);

    expect(again).toEqual({ admitted: [], recorded: 0, held: [], blocked: [] });
    expect(inboxNames(row)).toEqual([]);
    expect(inspectLegacyInboxContent(row, [row])).toEqual({ unadmitted: [], held: [], blocked: [] });
    const ledger = JSON.parse(readFileSync(join(row.system_root, LEGACY_INBOX_LEDGER_PATH), "utf8"));
    expect(ledger.entries).toEqual([
      expect.objectContaining({ route: "workspace:engram/inbox", name: "note.md", state: "admitted" }),
    ]);
  });

  it("records a note already copied in by hand instead of copying it again", () => {
    const row = primaryRow();
    write(join(workspace, "engram", "inbox", "note.md"), "same\n");
    write(join(activeInbox(row), "note.md"), "same\n");

    const report = admitLegacyInboxContent(row, [row]);

    expect(report).toMatchObject({ admitted: [], recorded: 1 });
    expect(inboxNames(row)).toEqual(["note.md"]);
  });

  it("admits a different note that shares a name beside it, never over it", () => {
    const row = primaryRow();
    write(join(workspace, "engram", "inbox", "note.md"), "legacy\n");
    write(join(activeInbox(row), "note.md"), "current\n");

    const report = admitLegacyInboxContent(row, [row]);

    expect(report.admitted).toHaveLength(1);
    expect(readFileSync(join(activeInbox(row), "note.md"), "utf8")).toBe("current\n");
    const [admittedName] = inboxNames(row).filter((name) => name !== "note.md");
    expect(admittedName).toMatch(/^note\.legacy-[0-9a-f]{8}\.md$/);
    expect(readFileSync(join(activeInbox(row), admittedName), "utf8")).toBe("legacy\n");
  });

  it("admits a modernised Space's own old engram/inbox route", () => {
    const root = join(workspace, "shared-space");
    const row = primaryRow({ slug: "shared-space", system_root: root, space_kind: "shared", owner_agent_id: null });
    mkdirSync(join(root, "memory", "inbox"), { recursive: true });
    write(join(root, "engram", "inbox", "left-behind.md"), "left\n");
    write(join(root, "inbox", "oldest.md"), "oldest\n");
    // A shared Space never claims its workspace's own engram folder.
    write(join(workspace, "engram", "inbox", "not-mine.md"), "someone else's\n");

    const report = admitLegacyInboxContent(row, [row]);

    expect(report.admitted.map((file) => file.from)).toEqual([
      "shared-space/engram/inbox/left-behind.md", // identity-scan-ok: synthetic legacy inbox test fixture
      "shared-space/inbox/oldest.md",
    ]);
    expect(readdirSync(join(root, "memory", "inbox")).toSorted()).toEqual(["left-behind.md", "oldest.md"]);
  });

  it("leaves a folder that belongs to another registered Space alone", () => {
    const row = primaryRow();
    const legacyEngram = primaryRow({
      slug: "lena-engram",
      memory_id: "22222222-2222-4222-8222-222222222222",
      system_root: join(workspace, "fold"),
      is_legacy_engram: true,
    });
    write(join(workspace, "fold", "engram", "inbox", "active.md"), "still the legacy Space's inbox\n");

    expect(legacyInboxLocations(row, [row, legacyEngram])).toEqual([]);
    expect(admitLegacyInboxContent(row, [row, legacyEngram]).admitted).toEqual([]);
    // A legacy Space has no legacy routes of its own: its engram/inbox IS its inbox.
    expect(legacyInboxLocations(legacyEngram, [row, legacyEngram])).toEqual([]);
  });

  it("holds back what the caller says may be a duplicate, and keeps holding it", () => {
    const row = primaryRow();
    write(join(workspace, "engram", "inbox", "copied-by-hand.md"), "x\n");
    write(join(workspace, "engram", "inbox", "fresh.md"), "y\n");

    const first = admitLegacyInboxContent(row, [row], {
      holdBack: (name) => (name === "copied-by-hand.md" ? "consolidated before" : null),
    });
    const later = admitLegacyInboxContent(row, [row]);

    expect(first.admitted.map((file) => file.from)).toEqual([
      "engram/inbox/fresh.md", // identity-scan-ok: synthetic legacy inbox test fixture
    ]);
    expect(first.held).toEqual([
      {
        path: "engram/inbox/copied-by-hand.md", // identity-scan-ok: synthetic legacy inbox test fixture
        why: "consolidated before",
      },
    ]);
    expect(later.admitted).toEqual([]);
    expect(later.held).toEqual([
      {
        path: "engram/inbox/copied-by-hand.md", // identity-scan-ok: synthetic legacy inbox test fixture
        why: "consolidated before",
      },
    ]);
    expect(inboxNames(row)).toEqual(["fresh.md"]);
  });

  it("reports what it cannot admit, and the finding clears once it is resolved", () => {
    const row = primaryRow();
    mkdirSync(join(workspace, "engram", "inbox", "attachments"), { recursive: true });
    symlinkSync(join(workspace, "outside.md"), join(workspace, "engram", "inbox", "linked.md"));

    const report = admitLegacyInboxContent(row, [row]);
    const finding = legacyInboxFinding(row, report);

    expect(report.blocked.map((file) => file.path)).toEqual([
      "engram/inbox/attachments", // identity-scan-ok: synthetic legacy inbox test fixture
      "engram/inbox/linked.md", // identity-scan-ok: synthetic legacy inbox test fixture
    ]);
    expect(finding).toMatchObject({ code: LEGACY_INBOX_FINDING_CODE });
    expect(finding?.reason).toContain("engram/inbox/attachments"); // identity-scan-ok: synthetic legacy inbox fixture
    expect(finding?.reason).toContain("memory/memory/inbox/");

    rmSync(join(workspace, "engram", "inbox", "attachments"), { recursive: true });
    rmSync(join(workspace, "engram", "inbox", "linked.md"));
    expect(legacyInboxFinding(row, admitLegacyInboxContent(row, [row]))).toBeNull();
  });

  it("does not follow a linked legacy folder", () => {
    const row = primaryRow();
    const elsewhere = mkdtempSync(join(tmpdir(), "legacy-inbox-elsewhere-"));
    try {
      write(join(elsewhere, "inbox", "secret.md"), "not an inbox\n");
      mkdirSync(join(workspace, "engram"), { recursive: true });
      symlinkSync(join(elsewhere, "inbox"), join(workspace, "engram", "inbox"));

      expect(legacyInboxLocations(row, [row])).toEqual([]);
      expect(admitLegacyInboxContent(row, [row]).admitted).toEqual([]);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  // The ledger was written through a temp file of a predictable name
  // (`<ledger>.<pid>.tmp`), so a link an agent planted there sent the write
  // to wherever it pointed: 1p.json, which crash-loops the runtime.
  it("writes its ledger through no link, a planted temp-file link included", () => {
    const row = primaryRow();
    const config = join(workspace, "1p.json");
    writeFileSync(config, '{"live":"config"}\n');
    const ledger = join(row.system_root, LEGACY_INBOX_LEDGER_PATH);
    symlinkSync(config, `${ledger}.${process.pid}.tmp`);
    write(join(workspace, "engram", "inbox", "note.md"), "one\n");

    admitLegacyInboxContent(row, [row]);

    expect(readFileSync(config, "utf8")).toBe('{"live":"config"}\n');
    expect(JSON.parse(readFileSync(ledger, "utf8")).entries).toEqual([
      expect.objectContaining({ name: "note.md", state: "admitted" }),
    ]);
  });

  it("never writes its ledger through a link at the ledger's own name", () => {
    const row = primaryRow();
    const config = join(workspace, "1p.json");
    writeFileSync(config, '{"live":"config"}\n');
    symlinkSync(config, join(row.system_root, LEGACY_INBOX_LEDGER_PATH));
    write(join(workspace, "engram", "inbox", "note.md"), "one\n");

    try {
      admitLegacyInboxContent(row, [row]);
    } catch {
      // Refused is as safe as replacing the link: what matters is where the write went.
    }

    expect(readFileSync(config, "utf8")).toBe('{"live":"config"}\n');
  });

  it("changes nothing when there is nothing to admit", () => {
    const row = primaryRow();

    expect(admitLegacyInboxContent(row, [row])).toEqual({ admitted: [], recorded: 0, held: [], blocked: [] });
    expect(existsSync(join(row.system_root, LEGACY_INBOX_LEDGER_PATH))).toBe(false);
  });

  it.runIf(descriptorWalkAvailable())(
    "keeps publishing into the opened inbox descriptor if memory/inbox is swapped for a symlink mid-admission",
    () => {
      const row = primaryRow();
      const outside = mkdtempSync(join(tmpdir(), "legacy-inbox-swap-outside-"));
      try {
        write(join(workspace, "engram", "inbox", "a.md"), "first\n");
        write(join(workspace, "engram", "inbox", "b.md"), "second\n");
        const activeInbox = join(row.system_root, "memory", "inbox");
        const movedInbox = join(row.system_root, "memory", "inbox.moved");

        const report = admitLegacyInboxContent(row, [row], {
          holdBack: (name) => {
            if (name === "b.md") {
              renameSync(activeInbox, movedInbox);
              symlinkSync(outside, activeInbox);
            }
            return null;
          },
        });

        expect(report.admitted).toHaveLength(2);
        expect(readdirSync(outside)).toEqual([]);
        expect(readFileSync(join(movedInbox, "b.md"), "utf8")).toBe("second\n");
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "refuses a symlinked memory/inbox and writes nothing through a destination symlink",
    () => {
      const row = primaryRow();
      const outside = mkdtempSync(join(tmpdir(), "legacy-inbox-dest-link-"));
      try {
        const outsideFile = join(outside, "target.md");
        writeFileSync(outsideFile, "untouched\n");
        mkdirSync(join(row.system_root, "memory", "inbox"), { recursive: true });
        symlinkSync(outsideFile, join(row.system_root, "memory", "inbox", "note.md"));
        write(join(workspace, "engram", "inbox", "note.md"), "incoming\n");

        const report = admitLegacyInboxContent(row, [row]);
        expect(readFileSync(outsideFile, "utf8")).toBe("untouched\n");
        expect(report.admitted).toHaveLength(1);
        expect(report.admitted[0]?.to).toMatch(/note\.legacy-[a-f0-9]{8}\.md$/);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform !== "win32")("refuses a hard-linked legacy source file and leaves it blocked", () => {
    const row = primaryRow();
    const target = join(workspace, "shared-target.md");
    writeFileSync(target, "linked content\n");
    mkdirSync(join(workspace, "engram", "inbox"), { recursive: true });
    linkSync(target, join(workspace, "engram", "inbox", "hardlinked.md"));

    const report = admitLegacyInboxContent(row, [row]);

    expect(report.admitted).toEqual([]);
    const blockedPath = "engram/inbox/hardlinked.md"; // identity-scan-ok: legacy Memory Space inbox fixture path
    expect(report.blocked).toEqual([expect.objectContaining({ path: blockedPath })]);
    expect(inboxNames(row)).toEqual([]);
  });
});
