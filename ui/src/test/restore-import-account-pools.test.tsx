/** @vitest-environment jsdom */

/**
 * Before chosen items are imported, the reviewed plan says which account pools
 * will be used: a created project's pools here, the chats that go to Default
 * Project and how to put them elsewhere, and a single chat's own choice. A full
 * restore's preview says the last one too.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { ImportAccountPools, ImportPlanResponse, ImportPreviewSummary, ImportStatusResponse } from "@/gateway/backupApi";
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
vi.mock("@/lib/chat-attachment-store", () => ({ uploadWorkspaceFileHttp: () => new Promise(() => undefined) }));

import RestoreTab from "@/pages/backups/restore/RestoreTab";

beforeAll(() => installBlobReaders());

const WORKSHOP = "aaaaaaaa-0000-4000-8000-000000000003";
const CHAT_CHOICE = "If a chat in this backup had an account or account pool of its own, that choice may not come with it. The chat then follows";

function preview(overrides: Partial<ImportPreviewSummary> = {}): ImportPreviewSummary {
  return {
    summary: {
      sourceRuntimeVersion: "4.0.81",
      sourceInstanceLabel: "Old",
      counts: { chat: 7 },
      restoredBytes: 1000,
      hasInstanceEntity: false,
      includesSecrets: false,
      encrypted: true,
    },
    fullRestore: false,
    fresh: null,
    blockers: [],
    counts: { new: 7, collision: 0, missingDep: 0 },
    projectMappings: [{ sourceProjectId: WORKSHOP, status: "create", targetProjectId: WORKSHOP, suggestedName: "Workshop" }],
    requiresTargetProject: false,
    projects: [{ sourceId: WORKSHOP, name: "Workshop", description: null, isDefault: false }],
    brings: [],
    leftBehind: [],
    leftBehindCount: 0,
    ...overrides,
  } as ImportPreviewSummary;
}

function open(path: string, intent: "chosen" | "restore", shown: ImportPreviewSummary, accountPools?: ImportAccountPools) {
  const status: ImportStatusResponse = {
    importId: "imp1",
    status: "previewed",
    phase: "previewing",
    source: "upload",
    progress: { entitiesDone: 0, entitiesTotal: 0 },
    parts: [],
    preview: shown,
    hold: null,
    checklist: [],
    error: null,
  };
  const plan: ImportPlanResponse = {
    planDigest: "d1",
    counts: { create: 7, overwrite: 0, keep: 0, skip: 0, memberships: 0, foldSourceConnections: 0 },
    warnings: [],
    createdProjects: [],
    ...(accountPools ? { accountPools } : {}),
  };
  state.gateway = fakeGateway({
    "backup.import.status": () => status,
    "backup.import.items": () => ({ items: [], nextCursor: null, total: 0 }),
    "backup.import.plan": () => plan,
  });
  render(
    <MemoryRouter initialEntries={[path]}>
      <RestoreTab intent={intent} />
    </MemoryRouter>,
  );
}

async function reviewed(accountPools?: ImportAccountPools, shown = preview()): Promise<string[]> {
  open("/admin/backups/restore/chosen?import=imp1", "chosen", shown, accountPools);
  fireEvent.click(await screen.findByRole("button", { name: "Review exact plan" }));
  await screen.findByText("Exact import plan");
  const box = screen.queryByTestId("import-account-pools");
  return box ? [...box.children].map((line) => line.textContent ?? "") : [];
}

const facts = (overrides: Partial<ImportAccountPools> = {}): ImportAccountPools => ({
  poolsReadable: true,
  createdProjects: [],
  unreadableProjects: [],
  defaultProjectChats: [],
  canMatchProjects: true,
  addsChats: false,
  ...overrides,
});

describe("the reviewed plan of chosen items", () => {
  it("says which pools the created projects will be set to", async () => {
    const lines = await reviewed(
      facts({
        createdProjects: [
          { sourceProjectId: "a", name: "Studio", mainPool: "Work", alsoAllows: ["Research"], alsoAllowsMissing: false },
          { sourceProjectId: "b", name: "Lab", mainPool: null, alsoAllows: ["Research"], alsoAllowsMissing: false },
          { sourceProjectId: "c", name: "Shop", mainPool: "Work", alsoAllows: [], alsoAllowsMissing: true },
        ],
      }),
    );
    expect(lines).toEqual([
      "Account pools",
      "“Studio” will be set to this Arc's account pool “Work”, and also allows “Research”.",
      "“Lab” will be set to an account pool that isn't on this Arc. Chats that would use it pause until the project has another pool.",
      "“Lab” also allows this Arc's account pool “Research”.",
      "“Shop” will be set to this Arc's account pool “Work”.",
      "“Shop” also allows an account pool that isn't on this Arc.",
      "This Arc's pools can have other accounts than the ones used where the backup was made.",
    ]);
  });

  it("says which created projects' saved pools can't be read, and names no pool for them", async () => {
    expect(await reviewed(facts({ unreadableProjects: ["Lab"] }))).toEqual([
      "Account pools",
      "The account pools saved for “Lab” can't be read. Until you choose, its chats use your connected accounts only where you picked a pool for the chat yourself.",
    ]);
  });

  it("says which chats go to Default Project, how to change that, and why their project isn't created", async () => {
    const lines = await reviewed(facts({ defaultProjectChats: [{ sourceProjectId: WORKSHOP, name: "Workshop", chats: 7 }], addsChats: true }));
    expect(lines).toEqual([
      "Account pools",
      "7 chats from “Workshop” go to Default Project: this import neither creates that project nor matches it to one here. They follow Default Project's account pool settings. To put them somewhere else, match “Workshop” to a project here.",
      `${CHAT_CHOICE} this Arc's account pool settings.`,
    ]);
    expect(screen.getByText("Won't be created: chats alone don't create a project")).toBeInTheDocument();
  });

  it("offers no match where the page can't make one", async () => {
    const chats = facts({ defaultProjectChats: [{ sourceProjectId: WORKSHOP, name: "Workshop", chats: 7 }] });
    // Matched by itself at the preview, then deleted here: its row can't be changed.
    const automatic = preview({ projectMappings: [{ sourceProjectId: WORKSHOP, status: "automatic", targetProjectId: WORKSHOP }] });
    expect((await reviewed(chats, automatic))[1]).toMatch(/account pool settings\.$/);
    cleanup();
    expect((await reviewed({ ...chats, canMatchProjects: false }))[1]).toMatch(/account pool settings\.$/);
  });

  it("words several projects, one chat, and chats whose project the backup doesn't name", async () => {
    const lines = await reviewed(
      facts({
        defaultProjectChats: [
          { sourceProjectId: WORKSHOP, name: "Workshop", chats: 2 },
          { sourceProjectId: "g", name: "Garden", chats: 1 },
          { sourceProjectId: null, name: null, chats: 1 },
        ],
      }),
    );
    expect(lines.slice(1)).toEqual([
      "3 chats from “Workshop” and “Garden” go to Default Project: this import neither creates those projects nor matches them to ones here. They follow Default Project's account pool settings. To put them somewhere else, match those projects to ones here.",
      "1 chat goes to Default Project: this import neither creates its project nor matches it to one here. It follows Default Project's account pool settings.",
    ]);
  });

  it("asks to check the new projects while the pools can't be read", async () => {
    expect((await reviewed(facts({ poolsReadable: false }))).slice(1)).toEqual([
      "This Arc's account pools can't be read right now, so check the new projects' pools in their Advanced tab after the import.",
    ]);
  });

  it("says nothing when the import changes nothing about who pays", async () => {
    expect(await reviewed()).toEqual([]);
    expect(screen.getByText("Won't be created: nothing you chose belongs to it")).toBeInTheDocument();
  });
});

describe("a full restore's preview", () => {
  const full = (counts: Record<string, number>) =>
    preview({ fullRestore: true, fresh: { fresh: true, checkedAt: "2026-12-23T12:00:00.000Z" }, summary: { ...preview().summary, hasInstanceEntity: true, counts } });

  it("says that a chat's own account or pool may not come with it, in the page's text colour", async () => {
    open("/admin/backups/restore?import=imp1", "restore", full({ chat: 2, instance: 1 }));
    const line = await screen.findByText(`${CHAT_CHOICE} the account pool settings restored from the backup.`);
    expect(line).toHaveClass("text-sm");
    expect(line).not.toHaveClass("text-muted-foreground");
  });

  it("says nothing of it when the backup has no chats", async () => {
    open("/admin/backups/restore?import=imp1", "restore", full({ agent: 1, instance: 1 }));
    await screen.findByRole("heading", { name: "Ready to restore" });
    expect(screen.queryByText(new RegExp("account pool settings restored"))).not.toBeInTheDocument();
  });
});
