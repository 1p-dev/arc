/** @vitest-environment jsdom */

/**
 * A workspace row's count and date line up with every other row's.
 *
 * Operator, 2026-10-27: the Items header already says items, so a folder's
 * count stands alone; and an empty folder, which has nothing to download,
 * drew its count and date one column to the right of the rest because its
 * download slot collapsed. Pinned: the bare count, and the slot kept.
 */

import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import WorkspaceEntry from "@/components/workspace/WorkspaceEntry";
import type { WorkspaceDirEntry } from "@/gateway/jobsApi";

const MODIFIED = "2026-10-22T10:00:00.000Z";

function dir(name: string, childCount: number): WorkspaceDirEntry {
  return { name, path: name, kind: "directory", childCount, modifiedAt: MODIFIED };
}

function row(entry: WorkspaceDirEntry) {
  return render(
    <WorkspaceEntry entry={entry} onOpen={vi.fn()} onDownload={vi.fn()} onDownloadDir={vi.fn()} />,
  );
}

describe("workspace row columns", () => {
  it("shows a folder's count without an items suffix", () => {
    row(dir("Reports", 3));
    expect(screen.getByText("3")).toBeTruthy();
    expect(screen.queryByText(/items?$/)).toBeNull();
  });

  it("keeps the download slot on an empty folder so its columns line up", () => {
    const { container } = row(dir("Empty", 0));
    expect(screen.getByText("empty")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Download/ })).toBeNull();
    expect(container.querySelector('[data-testid="download-slot"]')?.className).toContain("w-8");
  });

  it("draws the download button, not the slot, on a folder with something in it", () => {
    const { container } = row(dir("Reports", 1));
    expect(screen.getByRole("button", { name: "Download Reports as zip" })).toBeTruthy();
    expect(container.querySelector('[data-testid="download-slot"]')).toBeNull();
  });
});
