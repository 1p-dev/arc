/**
 * Sizes on the backup pages: one formatter, decimal units labelled as such
 * (1 GB is 1,000,000,000 bytes, as disks and downloads are sized), and the
 * size of a download kept apart from the size once restored. The Backup tab
 * once said "GB" over a number worked out in GiB, which put 12.26 GB at 11.42.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { formatDecimalBytes } from "@/lib/bytes";
import { pullProgress } from "@/pages/backups/move/move-view";

const SRC = path.resolve(__dirname, "..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [full] : [];
  });
}

/** The backup pages and the words they share. */
function backupUiFiles(): string[] {
  const gateway = readdirSync(path.join(SRC, "gateway"))
    .filter((name) => /^backup.*\.ts$/.test(name))
    .map((name) => path.join(SRC, "gateway", name));
  return [...sourceFiles(path.join(SRC, "pages", "backups")), ...gateway];
}

/** True when a source file uses the binary formatter, by import or by call. */
function usesBinaryFormatter(file: string): boolean {
  return /\bformatBytes\b/.test(readFileSync(file, "utf8"));
}

describe("sizes on the backup pages", () => {
  it("are decimal, and labelled the way they are counted", () => {
    expect(formatDecimalBytes(12_260_000_000)).toBe("12.26 GB");
    expect(formatDecimalBytes(9_590_000_000)).toBe("9.59 GB");
    expect(formatDecimalBytes(1_200_000_000_000)).toBe("1.20 TB");
    expect(formatDecimalBytes(512_000_000)).toBe("512.0 MB");
    expect(formatDecimalBytes(1_500)).toBe("1.5 kB");
    expect(formatDecimalBytes(999)).toBe("999 B");
    expect(formatDecimalBytes(0)).toBe("0 B");
    // A GiB is more than a GB, and says so.
    expect(formatDecimalBytes(1024 ** 3)).toBe("1.07 GB");
    expect(formatDecimalBytes(Number.NaN)).toBe("");
    expect(formatDecimalBytes(-1)).toBe("");
  });

  it("all come from the one decimal formatter", () => {
    // The check can see the binary formatter where it is still used, outside the backup pages.
    expect(usesBinaryFormatter(path.join(SRC, "pages", "SystemResources.tsx"))).toBe(true);
    const files = backupUiFiles();
    const formatting = files.filter((file) => /\bformatDecimalBytes\b/.test(readFileSync(file, "utf8")));
    // The pages that show sizes are found, so an empty list cannot pass.
    expect(formatting.map((file) => path.relative(SRC, file).split(path.sep).join("/"))).toEqual(
      expect.arrayContaining([
        "gateway/backupWords.ts",
        "pages/backups/BackupTab.tsx",
        "pages/backups/move/PullPanel.tsx",
        "pages/backups/move/move-view.ts",
        "pages/backups/restore/RestoreTab.tsx",
      ]),
    );
    expect(files.filter(usesBinaryFormatter).map((file) => path.relative(SRC, file))).toEqual([]);
  });

  it("say what is downloaded while a pull runs", () => {
    const progress = pullProgress([
      { partNumber: 1, bytesDone: 1_000_000_000, bytes: 1_000_000_000, state: "received" },
      { partNumber: 2, bytesDone: 500_000_000, bytes: 1_000_000_000, state: "receiving" },
    ]);
    expect(progress.line).toBe("Pulling part 2 of 2 · 1.50 GB of 2.00 GB downloaded");
  });
});
