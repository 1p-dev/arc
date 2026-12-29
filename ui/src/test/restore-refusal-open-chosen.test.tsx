/** @vitest-environment jsdom */

/**
 * Pressing "Import chosen items" on any Restore refusal screen (instance in use,
 * backup too old, or unrestorable whole) opens the item-choosing review for the
 * same import without starting empty or uploading again. Opening /restore/chosen
 * directly is unchanged, and returning to the Restore tab never starts a restore
 * by itself.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectContextValue } from "@/contexts/ProjectContext";
import type { ImportPreviewSummary, ImportStatusResponse, PreviewBlocker } from "@/gateway/backupApi";
import type { GatewayClient } from "@/gateway/client";
import type { ConnectionStatus } from "@/gateway/types";
import type { SurfaceFacts } from "@/hooks/use-surface";
import type { RecentProjectUsage } from "@/hooks/useRecentProjects";
import type { AgentEntry } from "@/monitors/agents";
import type { Project } from "@/monitors/projects";
import type { AssistExplainButton } from "@/site-assist/AssistPrompt";
import type { AssistSurface } from "@/site-assist/SiteAssistContext";
import type { SiteAssistDefinition } from "@/site-assist/schema";
import type { uploadWorkspaceFileHttp } from "@/lib/chat-attachment-store";
import { fakeGateway, installBlobReaders } from "./backup-fixtures";

type FakeGateway = ReturnType<typeof fakeGateway>;

const state = vi.hoisted(() => ({
  gateway: null as unknown as FakeGateway,
}));

const PROJECT_ONE: Project = {
  id: "p1",
  name: "Project One",
  description: null,
  avatar: { kind: "default" },
  defaultWorkspaceId: null,
  parentId: null,
  createdAt: "2026-09-30T10:00:00.000Z",
  updatedAt: "2026-09-30T10:00:00.000Z",
  counts: {
    agent: 0,
    workspace: 0,
    memory: 0,
    job: 0,
    flow: 0,
    scheduled_task: 0,
    contact_list: 0,
    team: 0,
  },
};

vi.mock("@/gateway/hooks", () => ({
  useGateway: (): GatewayClient => state.gateway as unknown as GatewayClient,
  useGatewayStatus: (): { status: ConnectionStatus; error: string | null } => ({
    status: "connected",
    error: null,
  }),
}));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: (
    _def: SiteAssistDefinition | null | undefined,
    _surface?: AssistSurface,
  ): void => undefined,
}));
vi.mock("@/site-assist/AssistPrompt", () => ({
  AssistExplainButton: (_props: Parameters<typeof AssistExplainButton>[0]): null => null,
}));
vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: (): boolean => false,
}));
vi.mock("@/hooks/use-surface", () => ({
  useSurface: (): SurfaceFacts => ({
    surface: "desktop",
    desktop: true,
    mobile: false,
    sidekickPanel: false,
  }),
}));
vi.mock("@/hooks/useWakeLock", () => ({
  useWakeLock: (_active: boolean): void => undefined,
}));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: (): ProjectContextValue => ({
    enabled: true,
    scope: { kind: "project", projectId: PROJECT_ONE.id },
    ready: true,
    allProjects: false,
    scopeProjectId: PROJECT_ONE.id,
    requireProjectId: () => PROJECT_ONE.id,
    lastProjectId: PROJECT_ONE.id,
    selectedProjectId: PROJECT_ONE.id,
    setSelectedProjectId: () => undefined,
    setAllProjects: () => undefined,
    selectedProject: PROJECT_ONE,
    projects: [PROJECT_ONE],
    projectsReadFailed: false,
    pinnedProjectIds: new Set<string>(),
    maxProjectDepth: 1,
    canPinProjects: false,
    setProjectPinned: async () => undefined,
    loading: false,
  }),
}));
vi.mock("@/hooks/useRecentProjects", () => ({
  useRecentProjects: (): RecentProjectUsage => ({}),
}));
vi.mock("@/monitors/hooks", () => ({
  useAgentList: (): AgentEntry[] => [],
}));
vi.mock("@/lib/chat-attachment-store", () => ({
  uploadWorkspaceFileHttp: (
    _gateway: GatewayClient,
    _input: Parameters<typeof uploadWorkspaceFileHttp>[1],
  ): Promise<{ size?: number }> => new Promise(() => undefined),
}));

import Backups from "@/pages/Backups";
import RestoreTab from "@/pages/backups/restore/RestoreTab";

function Where() {
  const location = useLocation();
  return <div data-testid="where">{`${location.pathname}${location.search}`}</div>;
}

function preview(overrides: Partial<ImportPreviewSummary> = {}): ImportPreviewSummary {
  return {
    summary: {
      sourceRuntimeVersion: "4.1.0",
      sourceInstanceLabel: "old-arc",
      counts: { agent: 1, chat: 2, instance: 1 },
      restoredBytes: 4096,
      hasInstanceEntity: true,
      includesSecrets: false,
      encrypted: false,
    },
    fullRestore: true,
    fresh: { fresh: true, checkedAt: "2026-12-28T00:00:00.000Z" },
    blockers: [],
    counts: { new: 2, collision: 1, missingDep: 0 },
    projectMappings: [],
    requiresTargetProject: false,
    projects: [],
    brings: [],
    leftBehind: [],
    leftBehindCount: 0,
    ...overrides,
  };
}

function status(overrides: Partial<ImportStatusResponse> = {}): ImportStatusResponse {
  return {
    importId: "imp1",
    status: "previewed",
    phase: "previewing",
    source: "upload",
    progress: { entitiesDone: 0, entitiesTotal: 0 },
    parts: [],
    preview: preview(),
    hold: null,
    checklist: [],
    error: null,
    ...overrides,
  };
}

function installGateway(current: ImportStatusResponse) {
  const itemCalls: Array<Record<string, unknown>> = [];
  const createCalls: Array<Record<string, unknown>> = [];
  const planCalls: Array<Record<string, unknown>> = [];
  const applyCalls: Array<Record<string, unknown>> = [];
  state.gateway = fakeGateway({
    "backup.import.status": () => current,
    "backup.import.items": (params: Record<string, unknown>) => {
      itemCalls.push(params);
      return {
        items: [
          {
            type: "agent",
            id: "a1",
            name: "Alpha",
            action: "collision",
            missing: [],
            addedBy: "selection",
            dependencyReason: null,
          },
        ],
        nextCursor: null,
        total: 1,
      };
    },
    "backup.import.create": (params: Record<string, unknown>) => {
      createCalls.push(params);
      return { importId: "imp-unexpected", freeBytes: 1_000_000 };
    },
    "backup.import.plan": (params: Record<string, unknown>) => {
      planCalls.push(params);
      return {
        planDigest: "d1",
        counts: { create: 0, overwrite: 0, keep: 1, skip: 0, memberships: 0, foldSourceConnections: 0 },
        warnings: [],
        createdProjects: [],
      };
    },
    "backup.import.apply": (params: Record<string, unknown>) => {
      applyCalls.push(params);
      return { started: true };
    },
  });
  return { itemCalls, createCalls, planCalls, applyCalls };
}

function renderBackups(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/admin/backups" element={<Backups />} />
        <Route path="/admin/backups/:tab" element={<Backups />} />
        <Route path="/admin/backups/restore/chosen" element={<Backups />} />
      </Routes>
      <Where />
    </MemoryRouter>,
  );
}

const originalHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
const originalWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");

beforeAll(() => {
  installBlobReaders();
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 320 });
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 600 });
});

afterAll(() => {
  if (originalHeight) Object.defineProperty(HTMLElement.prototype, "offsetHeight", originalHeight);
  if (originalWidth) Object.defineProperty(HTMLElement.prototype, "offsetWidth", originalWidth);
});

beforeEach(() => {
  state.gateway = fakeGateway({});
});

describe("Import chosen items button on Restore refusal screens", () => {
  const refusals: ReadonlyArray<{
    name: string;
    title: string;
    blockers: PreviewBlocker[];
    fresh?: ImportPreviewSummary["fresh"];
  }> = [
    {
      name: "instance in use",
      title: "A full restore needs a new, empty instance",
      blockers: [{ code: "not_fresh", detail: { instanceOnly: true } }],
      fresh: {
        fresh: false,
        checkedAt: "2026-12-28T00:00:00.000Z",
        findings: [{ area: { kind: "entity", entityType: "chat" }, count: 1, examples: [] }],
      },
    },
    {
      name: "too old",
      title: "This backup is too old for this version of Arc",
      blockers: [
        {
          code: "too_old",
          detail: { instanceOnly: true, sourceRuntimeVersion: "0.3.99", oldestSupported: "0.3.100" },
        },
      ],
    },
    {
      name: "unrestorable whole",
      title: "This backup can't be restored whole",
      blockers: [
        {
          code: "integrity",
          detail: { instanceOnly: true, problems: ["file: state:devices/paired.json"] },
        },
      ],
    },
  ];

  it.each(refusals)(
    "opens item choosing for the same import when pressed on the $name refusal screen",
    async ({ title, blockers, fresh }) => {
      const { itemCalls, createCalls } = installGateway(
        status({
          preview: preview({
            blockers,
            ...(fresh ? { fresh } : {}),
          }),
        }),
      );
      renderBackups("/admin/backups/restore?import=imp1");

      expect(await screen.findByText(title)).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Import chosen items" }));

      expect(await screen.findByRole("button", { name: "Review exact plan" })).toBeInTheDocument();
      expect(await screen.findByText("Alpha")).toBeInTheDocument();
      expect(screen.getByTestId("where")).toHaveTextContent("/admin/backups/restore/chosen?import=imp1");
      expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Import chosen items");
      expect(screen.queryByText(title)).not.toBeInTheDocument();
      expect(screen.queryByRole("heading", { name: "Choose a backup to import from" })).not.toBeInTheDocument();
      expect(itemCalls.length).toBeGreaterThan(0);
      expect(itemCalls.every((call) => call.importId === "imp1")).toBe(true);
      expect(createCalls).toEqual([]);
    },
  );

  it("opens item choosing even when RestoreTab is mounted standalone without a route change", async () => {
    const { itemCalls } = installGateway(
      status({
        preview: preview({
          blockers: [{ code: "not_fresh", detail: { instanceOnly: true } }],
        }),
      }),
    );
    render(
      <MemoryRouter initialEntries={["/admin/backups/restore?import=imp1"]}>
        <RestoreTab intent="restore" />
      </MemoryRouter>,
    );

    expect(await screen.findByText("A full restore needs a new, empty instance")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Import chosen items" }));

    expect(await screen.findByRole("button", { name: "Review exact plan" })).toBeInTheDocument();
    expect(itemCalls.every((call) => call.importId === "imp1")).toBe(true);
  });

  it("keeps /restore/chosen unchanged and does not restore the instance when going back to the Restore tab", async () => {
    const { itemCalls, planCalls, applyCalls } = installGateway(status());
    renderBackups("/admin/backups/restore/chosen?import=imp1");

    expect(await screen.findByRole("button", { name: "Review exact plan" })).toBeInTheDocument();
    expect(await screen.findByText("Alpha")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Import chosen items");
    expect(screen.queryByRole("button", { name: "Restore everything" })).not.toBeInTheDocument();
    expect(itemCalls.every((call) => call.importId === "imp1")).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Restore" }));

    await waitFor(() =>
      expect(screen.getByTestId("where")).toHaveTextContent("/admin/backups/restore?import=imp1"),
    );
    expect(await screen.findByRole("heading", { name: "Ready to restore" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Restore everything" })).toBeInTheDocument();
    expect(planCalls).toEqual([]);
    expect(applyCalls).toEqual([]);
  });

  it("returns to the refusal screen without restoring when going back to Restore after clicking Import chosen items", async () => {
    const { planCalls, applyCalls } = installGateway(
      status({
        preview: preview({
          blockers: [{ code: "not_fresh", detail: { instanceOnly: true } }],
        }),
      }),
    );
    renderBackups("/admin/backups/restore?import=imp1");

    expect(await screen.findByText("A full restore needs a new, empty instance")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Import chosen items" }));
    expect(await screen.findByRole("button", { name: "Review exact plan" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Restore" }));

    await waitFor(() =>
      expect(screen.getByTestId("where")).toHaveTextContent("/admin/backups/restore?import=imp1"),
    );
    expect(await screen.findByText("A full restore needs a new, empty instance")).toBeInTheDocument();
    expect(planCalls).toEqual([]);
    expect(applyCalls).toEqual([]);
  });
});
