/** @vitest-environment jsdom */

// A chosen-items export carries a project's home Workspace with anything from
// that project, because a project the restore creates needs its home. On
// ai.host.example.com (v0.3.282 shakedown) one ticked Workspace brought the home and
// its 1,151 files while the row said "1 Workspace". Operator ruling
// (2026-10-02): an unticked home travels as its record only, empty, and the
// picker, the row and info.txt all say so.

import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExportListItem } from "@/gateway/backupContracts";
import { GatewayContext } from "@/gateway/store";
import { additionsSummary } from "@/pages/backups/export-summary";
import { homeWorkspaceNote } from "@/pages/backups/ProjectScopePicker";
import WorkspacesPanel from "@/pages/backups/WorkspacesPanel";

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    selectedProjectId: "testing",
    projects: [{ id: "testing", name: "Testing", defaultWorkspaceId: "testing-home" }],
    pinnedProjectIds: new Set(),
  }),
}));
vi.mock("@/hooks/useRecentProjects", () => ({ useRecentProjects: () => new Map() }));

const row: ExportListItem = {
  exportId: "export-1",
  kind: "selective",
  createdAt: "2026-10-02T13:10:00.000Z",
  status: "ready",
  includesSecrets: false,
  encrypted: false,
  partCount: 1,
  totalBytes: 6_000_000,
  section: "workspaces",
  selection: { workspaces: ["probe"] },
  added: [{ type: "workspace", name: "Testing Workspace", why: "projectHome", projectName: "Testing" }],
  expiresAt: "2026-10-03T13:10:00.000Z",
  error: null,
  errorCode: null,
};

const request = vi.fn();
const gateway = { status: "connected", request, onStatus: vi.fn(() => () => undefined) };

beforeEach(() => {
  request.mockReset().mockImplementation(async (method: string) => {
    if (method === "backup.export.list") return { ok: true, payload: { items: [row], nextCursor: null, total: 1 } };
    if (method === "backup.export.candidates") return { ok: true, payload: { items: [], nextCursor: null, total: 0 } };
    if (method === "backup.export.counts") return { ok: true, payload: { counts: {} } };
    if (method === "backup.export.status") return { ok: false, error: { code: "not_found", message: "gone" } };
    throw new Error(`Unexpected method: ${method}`);
  });
});

describe("what a chosen-items export carries beyond what was ticked", () => {
  it("says before the export that the project's home Workspace travels too", async () => {
    render(
      <MemoryRouter>
        <GatewayContext.Provider value={gateway as never}>
          <WorkspacesPanel />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );
    expect(document.querySelector("[data-project-home-note]")?.textContent).toBe(
      "Anything exported from Testing also brings its home Workspace, empty unless you tick it: a project the restore creates needs its home.",
    );
    // And the row names it afterwards, beside "1 Workspace".
    await waitFor(() => expect(screen.getByText("1 Workspace")).toBeInTheDocument());
    expect(document.querySelector("[data-row-added]")?.textContent).toBe(
      "Also holds the Testing Workspace (empty), the home of Testing.",
    );
  });

  it("words each addition, and counts past the first three", () => {
    expect(additionsSummary(undefined)).toBeNull();
    expect(additionsSummary([])).toBeNull();
    expect(
      additionsSummary([
        { type: "workspace", name: "Launch Home", why: "projectHome", projectName: "Launch" },
        { type: "agent", name: "Writer", why: "dependency" },
        { type: "workspace", name: "Drafts", why: "dependency" },
        { type: "workspace", name: "Archive", why: "dependency" },
        { type: "flow", name: "Weekly", why: "dependency" },
      ]),
    ).toBe(
      "Also holds the Launch Home (empty), the home of Launch; Writer (Agent), which a chosen item uses; Drafts (Workspace), which a chosen item uses; and 2 more.",
    );
  });

  it("notes the home only for a project that has one, and every touched project's for all projects", () => {
    const projects = [
      { id: "with-home", name: "With Home", defaultWorkspaceId: "home" },
      { id: "homeless", name: "Homeless", defaultWorkspaceId: null },
    ];
    expect(homeWorkspaceNote({ kind: "project", projectId: "with-home" }, projects)).toMatch(
      /^Anything exported from With Home also brings its home Workspace, empty unless you tick it/,
    );
    expect(homeWorkspaceNote({ kind: "project", projectId: "homeless" }, projects)).toBeNull();
    expect(homeWorkspaceNote({ kind: "allProjects" }, projects)).toBe(
      "Each project the chosen items belong to also brings its home Workspace, empty unless you tick it.",
    );
  });
});
