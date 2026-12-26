/** @vitest-environment jsdom */

/**
 * The result of importing chosen items says what it left alone on the projects
 * that were already here (their account pools, which decide who pays, and
 * their default workspaces) and where each is changed.
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ImportExistingProject, ImportStatusResponse } from "@/gateway/backupApi";
import { fakeGateway, installBlobReaders } from "./backup-fixtures";

const state = vi.hoisted(() => ({
  gateway: null as unknown as ReturnType<typeof import("./backup-fixtures").fakeGateway>,
  agents: [] as Array<{ id: string; name?: string }>,
  selectProject: vi.fn(),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: () => undefined }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/hooks/useWakeLock", () => ({ useWakeLock: () => undefined }));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    projects: [],
    selectedProjectId: "p1",
    pinnedProjectIds: new Set(),
    setSelectedProjectId: state.selectProject,
  }),
}));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => state.agents }));
vi.mock("@/lib/chat-attachment-store", () => ({ uploadWorkspaceFileHttp: () => new Promise(() => undefined) }));

import RestoreTab from "@/pages/backups/restore/RestoreTab";

beforeAll(() => installBlobReaders());
beforeEach(() => {
  state.agents = [{ id: "helper", name: "Helper" }, { id: "main", name: "Mai" }];
  state.selectProject.mockClear();
});

const kept = (name: string): ImportExistingProject => ({ projectId: `id-${name}`, name, defaultWorkspace: "kept" });
const studioSet: ImportExistingProject = {
  projectId: "id-Studio",
  name: "Studio",
  defaultWorkspace: "set",
  defaultWorkspaceName: "Studio files",
};

async function renderResult(existingProjects?: ImportExistingProject[]): Promise<void> {
  const status: ImportStatusResponse = {
    importId: "imp1",
    status: "applied",
    phase: "done",
    source: "upload",
    progress: { entitiesDone: 3, entitiesTotal: 3 },
    parts: [],
    preview: null,
    hold: null,
    checklist: [],
    error: null,
    ...(existingProjects ? { existingProjects } : {}),
  };
  state.gateway = fakeGateway({ "backup.import.status": () => status });
  render(
    <MemoryRouter initialEntries={["/admin/backups/restore/chosen?import=imp1"]}>
      <RestoreTab intent="chosen" />
    </MemoryRouter>,
  );
  await screen.findByRole("heading", { name: "Restored" });
}

const line = () => screen.getByTestId("import-existing-projects").textContent;

describe("the result of importing chosen items", () => {
  it("names one project that was already here, and links to where its pools are changed", async () => {
    await renderResult([kept("Studio")]);
    expect(line()).toBe(
      "Studio was already here, so it kept its account pool settings and default workspace. To change the pools, open the project's Advanced tab. To change the default workspace, ask Mai.",
    );
    const link = screen.getByRole("link", { name: "Advanced tab" });
    expect(link).toHaveAttribute("href", "/project/advanced");
    fireEvent.click(link);
    expect(state.selectProject).toHaveBeenCalledWith("id-Studio");
  });

  it("names every one of several projects", async () => {
    await renderResult([kept("Studio"), kept("Clients"), kept("Default Project")]);
    expect(line()).toBe(
      "Studio, Clients and Default Project were already here, so they kept their account pool settings and default workspaces. To change the pools, open a project's Advanced tab. To change a default workspace, ask Mai.",
    );
    expect(screen.queryByRole("link", { name: "Advanced tab" })).not.toBeInTheDocument();
  });

  it("says which project had its default workspace set by the import", async () => {
    await renderResult([studioSet]);
    expect(line()).toBe(
      "Studio was already here, so it kept its account pool settings. Studio had no default workspace it could use, so this import set it to “Studio files”. To change the pools, open the project's Advanced tab. To change the default workspace, ask Mai.",
    );
  });

  it("keeps the two kinds of project apart", async () => {
    await renderResult([kept("Clients"), studioSet]);
    expect(line()).toBe(
      "Clients was already here, so it kept its account pool settings and default workspace. Studio was already here, so it kept its account pool settings. Studio had no default workspace it could use, so this import set it to “Studio files”. To change the pools, open a project's Advanced tab. To change a default workspace, ask Mai.",
    );
  });

  it("says a project still has no default workspace to change, only one to set", async () => {
    await renderResult([{ projectId: "id-Studio", name: "Studio", defaultWorkspace: "none" }]);
    expect(line()).toBe(
      "Studio was already here, so it kept its account pool settings. To change the pools, open the project's Advanced tab. To set or change the default workspace, ask Mai.",
    );
  });

  it("says your main agent when its name can't be read", async () => {
    state.agents = [];
    await renderResult([kept("Studio")]);
    expect(line()).toContain("ask your main agent.");
  });

  it("says nothing when no project was already here", async () => {
    await renderResult();
    expect(screen.queryByTestId("import-existing-projects")).not.toBeInTheDocument();
  });
});

describe("a full restore that stopped after its projects came across", () => {
  it.each(["needs_attention", "failed"] as const)("(%s) names the projects whose chats wait for their account pools, and no other finish step", async (ended) => {
    const line = (kind: "chooseAccountPools" | "reissueApiKey", label: string) => ({
      kind,
      label,
      link: null,
      done: false,
      detail: null,
    });
    const status: ImportStatusResponse = {
      importId: "imp1",
      status: ended,
      phase: "done",
      source: "upload",
      progress: { entitiesDone: 3, entitiesTotal: 3 },
      parts: [],
      preview: null,
      hold: null,
      checklist: [line("chooseAccountPools", "Choose the account pools of Studio"), line("reissueApiKey", "Issue new API keys")],
      error: "The restore could not be finished.",
    };
    state.gateway = fakeGateway({ "backup.import.status": () => status });
    render(
      <MemoryRouter initialEntries={["/admin/backups/restore?import=imp1"]}>
        <RestoreTab intent="restore" />
      </MemoryRouter>,
    );
    expect(await screen.findByText("The restore stopped")).toBeTruthy();
    expect(screen.getByText("Choose the account pools of Studio")).toBeTruthy();
    expect(screen.getByText(/^The backup's account pools may not be on this Arc yet\./)).toBeTruthy();
    expect(screen.queryByText("Issue new API keys")).toBeNull();
  });
});
