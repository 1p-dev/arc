/** @vitest-environment jsdom */

/**
 * Import chosen items: the Import button hands the import to the runtime,
 * which applies it in the background, and the tab shows it running at once.
 * It used to show nothing: the request returned in an instant, the spinner
 * went with it, and the tab only noticed on its settled poll ten seconds later
 * (operator, 2026-10-09).
 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { ImportPlanResponse, ImportPreviewSummary, ImportStatusResponse } from "@/gateway/backupApi";
import { fakeGateway, installBlobReaders } from "./backup-fixtures";

const state = vi.hoisted(() => ({
  gateway: null as unknown as ReturnType<typeof import("./backup-fixtures").fakeGateway>,
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: () => undefined }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/hooks/useWakeLock", () => ({ useWakeLock: () => undefined }));
vi.mock("@/hooks/useRecentProjects", () => ({ useRecentProjects: () => new Map() }));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ projects: [{ id: "p1", name: "Project One" }], selectedProjectId: "p1", pinnedProjectIds: new Set() }),
}));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [] }));
// The re-check dialog asks how this installation signs in (ReauthCheck.tsx): with a password, here.
vi.mock("@/gateway/playerOneAuthApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/playerOneAuthApi")>()),
  createPlayerOneAuthApi: () => ({
    gatewayStatus: async () => ({ gatewayReachable: true, signIn: { methods: ["password"] } }),
  }),
}));
vi.mock("@/lib/chat-attachment-store", () => ({ uploadWorkspaceFileHttp: () => new Promise(() => undefined) }));

import RestoreTab from "@/pages/backups/restore/RestoreTab";

beforeAll(() => installBlobReaders());

const preview: ImportPreviewSummary = {
  summary: {
    sourceRuntimeVersion: "0.3.286",
    sourceInstanceLabel: "Team",
    counts: { chat: 3, agent: 1 },
    restoredBytes: 1000,
    hasInstanceEntity: false,
    includesSecrets: false,
    encrypted: false,
  },
  fullRestore: false,
  fresh: null,
  blockers: [],
  counts: { new: 3, collision: 1, missingDep: 0 },
  projectMappings: [],
  requiresTargetProject: false,
  projects: [],
  brings: [],
  leftBehind: [],
  leftBehindCount: 0,
};

function status(overrides: Partial<ImportStatusResponse> = {}): ImportStatusResponse {
  return {
    importId: "imp1",
    status: "previewed",
    phase: "previewing",
    source: "upload",
    progress: { entitiesDone: 0, entitiesTotal: 0 },
    parts: [],
    preview,
    hold: null,
    checklist: [],
    error: null,
    ...overrides,
  };
}

const plan: ImportPlanResponse = {
  planDigest: "d1",
  counts: { create: 3, overwrite: 0, keep: 1, skip: 0, memberships: 0, foldSourceConnections: 0 },
  warnings: [],
  createdProjects: [],
};

describe("pressing Import on the merge review", () => {
  it("shows the import running at once, without waiting for the next poll", async () => {
    let applied = false;
    state.gateway = fakeGateway({
      "backup.import.status": () =>
        applied ? status({ status: "applying", phase: "applying", progress: { entitiesDone: 1, entitiesTotal: 4 } }) : status(),
      "backup.import.items": () => ({
        items: [{ type: "agent", id: "a1", name: "Alpha", action: "collision", missing: [], addedBy: "selection", dependencyReason: null }],
        nextCursor: null,
        total: 1,
      }),
      "backup.import.plan": () => plan,
      "backup.import.apply": () => {
        applied = true;
        return { started: true };
      },
    });
    render(
      <MemoryRouter initialEntries={["/admin/backups/restore/chosen?import=imp1"]}>
        <RestoreTab intent="chosen" />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Review exact plan" }));
    await waitFor(() => expect((screen.getByRole("button", { name: "Import" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(await within(dialog).findByLabelText("Your password"), { target: { value: "hunter2" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Import" }));

    // The settled poll is ten seconds; the tab must not wait for it.
    expect(await screen.findByRole("heading", { name: "Restoring" }, { timeout: 2000 })).toBeInTheDocument();
    expect(applied).toBe(true);
  });
});
