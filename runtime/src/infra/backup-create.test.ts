import { describe, expect, it } from "vitest";
import { formatBackupCreateSummary, type BackupCreateResult } from "./backup-create.js";

function makeResult(overrides: Partial<BackupCreateResult> = {}): BackupCreateResult {
  return {
    createdAt: "2026-01-01T00:00:00.000Z",
    archiveRoot: "player-one-backup-2026-01-01",
    archivePath: "/tmp/player-one-backup.tar.gz",
    dryRun: false,
    includeWorkspace: true,
    onlyConfig: false,
    verified: false,
    assets: [],
    skipped: [],
    ...overrides,
  };
}

describe("formatBackupCreateSummary", () => {
  it("formats created archives with included and skipped paths", () => {
    const lines = formatBackupCreateSummary(
      makeResult({
        verified: true,
        assets: [
          {
            kind: "state",
            sourcePath: "/state",
            archivePath: "archive/state",
            displayPath: "~/.1p",
          },
        ],
        skipped: [
          {
            kind: "workspace",
            sourcePath: "/workspace",
            displayPath: "~/Projects/player-one",
            reason: "covered",
            coveredBy: "~/.1p",
          },
        ],
      }),
    );

    expect(lines).toEqual([
      "Backup archive: /tmp/player-one-backup.tar.gz",
      "Included 1 path:",
      "- state: ~/.1p",
      "Skipped 1 path:",
      "- workspace: ~/Projects/player-one (covered by ~/.1p)",
      "Created /tmp/player-one-backup.tar.gz",
      "Archive verification: passed",
    ]);
  });

  it("formats dry runs and pluralized counts", () => {
    const lines = formatBackupCreateSummary(
      makeResult({
        dryRun: true,
        assets: [
          {
            kind: "config",
            sourcePath: "/config",
            archivePath: "archive/config",
            displayPath: "~/.1p/config.json",
          },
          {
            kind: "credentials",
            sourcePath: "/oauth",
            archivePath: "archive/oauth",
            displayPath: "~/.1p/oauth",
          },
        ],
      }),
    );

    expect(lines).toEqual([
      "Backup archive: /tmp/player-one-backup.tar.gz",
      "Included 2 paths:",
      "- config: ~/.1p/config.json",
      "- credentials: ~/.1p/oauth",
      "Dry run only; archive was not written.",
    ]);
  });
});
