/** @vitest-environment jsdom */

/**
 * Importing a backup in the oldest format has no plan to count, so the review
 * and the password check say in words what happens to items already here. They
 * used to say "0 overwritten" and "Nothing else is changed or deleted" just
 * before overwriting.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { ImportPlanResponse, ImportPreviewSummary } from "@/gateway/backupApi";
import { wholeBackupImportWords } from "@/gateway/backupWords";
import { fakeGateway } from "./backup-fixtures";

const state = vi.hoisted(() => ({
  gateway: null as unknown as ReturnType<typeof import("./backup-fixtures").fakeGateway>,
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ projects: [], selectedProjectId: null, pinnedProjectIds: new Set() }),
}));
vi.mock("@/hooks/useRecentProjects", () => ({ useRecentProjects: () => new Map() }));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [] }));

import ImportsPanel from "@/pages/backups/ImportsPanel";

const preview: ImportPreviewSummary = {
  summary: {
    sourceRuntimeVersion: "0.3.80",
    sourceInstanceLabel: null,
    counts: { skill: 2 },
    restoredBytes: 1,
    hasInstanceEntity: false,
    includesSecrets: false,
    encrypted: false,
  },
  fullRestore: false,
  fresh: null,
  blockers: [],
  counts: { new: 1, collision: 1, missingDep: 0 },
  projectMappings: [],
  requiresTargetProject: false,
  projects: [],
  brings: [],
  leftBehind: [],
  leftBehindCount: 0,
};

const plan: ImportPlanResponse = {
  planDigest: "d1",
  counts: { create: 0, overwrite: 0, keep: 0, skip: 0, memberships: 0, foldSourceConnections: 0 },
  warnings: [],
  createdProjects: [],
};

async function review(planned: ImportPlanResponse): Promise<ReturnType<typeof vi.fn>> {
  state.gateway = fakeGateway({
    "backup.import.items": () => ({
      items: [{ type: "skill", id: "ours", name: "Ours", action: "collision", missing: [], addedBy: "selection", dependencyReason: null }],
      nextCursor: null,
      total: 1,
    }),
    "backup.import.plan": () => planned,
  });
  const askReauth = vi.fn(async () => null);
  render(
    <MemoryRouter>
      <ImportsPanel importId="imp1" preview={preview} askReauth={askReauth} onApplied={() => undefined} />
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Review exact plan" }));
  await waitFor(() => expect((screen.getByRole("button", { name: "Import" }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "Import" }));
  await waitFor(() => expect(askReauth).toHaveBeenCalledOnce());
  return askReauth;
}

describe("importing a backup in the oldest format", () => {
  it("says the same words in the review and at the password, and no counts", async () => {
    const askReauth = await review({ ...plan, wholeBackup: true });
    const words = wholeBackupImportWords(["skip"], false);
    expect(screen.getByText(words)).toBeInTheDocument();
    expect(screen.queryByText(/0 overwrite/)).not.toBeInTheDocument();
    expect(askReauth).toHaveBeenCalledWith(expect.objectContaining({ description: words }));
  });

  it("leaves the counts of every other backup as they were", async () => {
    const askReauth = await review({ ...plan, counts: { ...plan.counts, create: 1, keep: 1 } });
    expect(screen.getByText(/1 create · 0 overwrite · 1 use existing/)).toBeInTheDocument();
    expect(askReauth).toHaveBeenCalledWith(
      expect.objectContaining({ description: "1 new, 0 overwritten, 1 left as they are. Nothing else is changed or deleted." }),
    );
  });

  it("follows what was chosen for items already here, and names what is left out", () => {
    expect(wholeBackupImportWords(["overwrite"], false)).toBe("What isn't here yet is added, and items already here are overwritten.");
    expect(wholeBackupImportWords(["skip", "overwrite"], false)).toContain("as you chose for each");
    expect(wholeBackupImportWords(["skip", "skip"], false)).toBe(wholeBackupImportWords(["skip"], false));
    expect(wholeBackupImportWords(["skip"], true)).toMatch(/ Items missing something they need are left out\.$/);
  });
});
