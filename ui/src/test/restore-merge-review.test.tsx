/** @vitest-environment jsdom */

/**
 * The merge review (Import chosen items) says what the import will do, and
 * only that: a project row says "Will be created" only when the reviewed plan
 * creates it, the plan names the projects it creates, and the items the backup
 * lists that can't be restored are named with why, the rest still offered.
 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { ImportPlanResponse, ImportPreviewSummary } from "@/gateway/backupApi";
import { fakeGateway } from "./backup-fixtures";

const state = vi.hoisted(() => ({
  gateway: null as unknown as ReturnType<typeof import("./backup-fixtures").fakeGateway>,
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ projects: [{ id: "p1", name: "Project One" }], selectedProjectId: "p1", pinnedProjectIds: new Set() }),
}));
vi.mock("@/hooks/useRecentProjects", () => ({ useRecentProjects: () => new Map() }));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [] }));

import ImportsPanel from "@/pages/backups/ImportsPanel";

const SOURCE_PROJECT = "src-launch";

function preview(overrides: Partial<ImportPreviewSummary> = {}): ImportPreviewSummary {
  return {
    summary: {
      sourceRuntimeVersion: "0.3.280",
      sourceInstanceLabel: null,
      counts: { agent: 1, skill: 1 },
      restoredBytes: 1,
      hasInstanceEntity: false,
      includesSecrets: false,
      encrypted: false,
    },
    fullRestore: false,
    fresh: null,
    blockers: [],
    counts: { new: 0, collision: 1, missingDep: 0 },
    projectMappings: [{ sourceProjectId: SOURCE_PROJECT, status: "create", targetProjectId: SOURCE_PROJECT, suggestedName: "Launch" }],
    requiresTargetProject: false,
    projects: [{ sourceId: SOURCE_PROJECT, name: "Launch", description: null, isDefault: false }],
    brings: [],
    leftBehind: [],
    leftBehindCount: 0,
    ...overrides,
  };
}

function plan(createdProjects: string[]): ImportPlanResponse {
  return {
    planDigest: "d1",
    counts: { create: 0, overwrite: 0, keep: 1, skip: 0, memberships: 0, foldSourceConnections: 0 },
    warnings: [],
    createdProjects,
  };
}

function renderReview(summary: ImportPreviewSummary, planned: ImportPlanResponse) {
  state.gateway = fakeGateway({
    "backup.import.items": () => ({
      items: [{ type: "agent", id: "a1", name: "Alpha", action: "collision", missing: [], addedBy: "selection", dependencyReason: null }],
      nextCursor: null,
      total: 1,
    }),
    "backup.import.plan": () => planned,
  });
  return render(
    <MemoryRouter>
      <ImportsPanel importId="imp1" preview={summary} askReauth={async () => ({ password: "pw" })} onApplied={() => undefined} />
    </MemoryRouter>,
  );
}

describe("the merge review's projects", () => {
  it("says a project will be created only when the reviewed plan creates it", async () => {
    renderReview(preview(), plan([]));
    // Before the review: the proposal.
    expect(await screen.findByText("Will be created")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Review exact plan" }));
    expect(await screen.findByText("Won't be created: nothing you chose belongs to it")).toBeInTheDocument();
    expect(screen.queryByText("Will be created")).not.toBeInTheDocument();
    expect(screen.queryByText(/^New project/)).not.toBeInTheDocument();
  });

  it("names each project the plan creates, with the name it will have", async () => {
    renderReview(preview(), plan([SOURCE_PROJECT]));
    await screen.findByText("Will be created");
    fireEvent.click(screen.getByRole("button", { name: "Review exact plan" }));
    expect(await screen.findByText("New project: Launch")).toBeInTheDocument();
    expect(screen.getByText("Will be created")).toBeInTheDocument();
    await waitFor(() => expect((screen.getByRole("button", { name: "Import" }) as HTMLButtonElement).disabled).toBe(false));
  });
});

describe("a project the plan cannot create as chosen", () => {
  it("is a blocking item in the review, naming the project and the way out, with Import off", async () => {
    renderReview(preview(), {
      ...plan([]),
      warnings: [
        {
          code: "project_home_unlinked",
          sourceProjectId: SOURCE_PROJECT,
          entityKey: "workspace:launch-home",
          targetId: "kept-home",
          blocking: true,
        },
      ],
    });
    await screen.findByText("Will be created");
    fireEvent.click(screen.getByRole("button", { name: "Review exact plan" }));
    expect(
      await screen.findByText(
        "‘Launch’ can't be created: its home Workspace is one already here that isn't added to the project, and a new project needs its home. Tick “add to project” on its home Workspace, or choose “Don't map it” there so a new Workspace is made.",
      ),
    ).toBeInTheDocument();
    expect((screen.getByRole("button", { name: "Import" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("the merge review's items that can't be restored", () => {
  it("names each with why, and counts the ones past the list", async () => {
    renderReview(
      preview({
        itemProblems: [
          { type: "skill", id: "notes-only", name: "notes-only", problem: "missing_file" },
          { type: "agent", id: "a2", name: "Beta", problem: "checksum_mismatch" },
        ],
        itemProblemCount: 5,
      }),
      plan([]),
    );
    const list = await screen.findByRole("list", { name: "Can't be restored" });
    expect(within(list).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "notes-only (shared skill): its file isn't in the backup",
      "Beta (agent): its file was changed after the backup was made",
    ]);
    expect(screen.getByText("5 items in this backup can't be restored")).toBeInTheDocument();
    expect(screen.getByText("And 3 more.")).toBeInTheDocument();
  });

  it("says nothing when every item can be restored", async () => {
    renderReview(preview(), plan([]));
    expect(await screen.findByText("Will be created")).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Can't be restored" })).not.toBeInTheDocument();
  });
});
