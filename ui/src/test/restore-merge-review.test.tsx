/** @vitest-environment jsdom */

/**
 * The merge review (Import chosen items) says what the import will do, and
 * only that: a project row says "Will be created" only when the reviewed plan
 * creates it, the plan names the projects it creates, and the items the backup
 * lists that can't be restored are named with why, the rest still offered.
 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ImportItem, ImportItemsRequest, ImportPlanRequest, ImportPlanResponse, ImportPreviewSummary } from "@/gateway/backupApi";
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

describe("a list or provider that is here under another id", () => {
  it("is said in the review, and Import stays on", async () => {
    renderReview(preview(), {
      ...plan([]),
      warnings: [
        { code: "contact_list_other_id", sourceName: "Event guests", entityKey: "contactList:theirs", targetId: "ours", blocking: false },
        { code: "flow_provider_other_id", sourceName: "Bookings", entityKey: "flowProvider:theirs", targetId: "ours", blocking: false },
        { code: "flow_provider_new_id", sourceName: "Alerts", neverBuilt: true, blocking: false },
        { code: "agent_files_replaced", sourceName: "Nova", blocking: false },
        { code: "agent_joins_folder", sourceName: "Main", blocking: false },
        { code: "agent_joins_replaced", sourceName: "Kai", blocking: false },
        { code: "workspace_beside", sourceName: "Main files", agentName: "Main", blocking: false },
        { code: "agent_shares_folder", sourceName: "Nova", agentName: "Kai", blocking: false },
        { code: "workspace_is_memory", sourceName: "Nova files", memoryName: "Notes", blocking: false },
        { code: "agent_in_memory", sourceName: "Nova", memoryName: "Notes", blocking: false },
        { code: "agent_stays", sourceName: "Nova files", agentName: "Nova", blocking: false },
        { code: "flow_replaces_other", sourceName: "Invites", replacedFlows: ["Digest"], blocking: false },
      ],
    });
    await screen.findByText("Will be created");
    fireEvent.click(screen.getByRole("button", { name: "Review exact plan" }));
    expect(
      await screen.findByText(
        "The contact list ‘Event guests’ is already here under another id. A flow from this backup that uses it won't find it. Ask an agent to set the flow to the list that's here and build it again.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "The flow provider ‘Bookings’ is already here under another id. A flow from this backup that uses it by its id won't find it. Ask an agent to set the flow to the provider that's here and build it again.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "The flow provider ‘Alerts’ gets a new id here, because another provider already has its id. A flow from this backup that uses it by its id won't find it. Ask an agent to set the flow to ‘Alerts’ and build it.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("Nova and Kai use the same folder here. Overwriting Nova also replaces Kai's role and other files of its own.")).toBeInTheDocument();
    expect(screen.getByText("‘Nova files’ is also the Memory Space ‘Notes’ here, which this import doesn't replace. So no files from the backup are written there.")).toBeInTheDocument();
    expect(screen.getByText("Nova works in the folder of the Memory Space ‘Notes’, which this import doesn't replace. So Nova's role, other files and skills from the backup aren't written there.")).toBeInTheDocument();
    expect(screen.getByText("Nova stays as it is. So the backup's files for its role, knowledge and skills aren't written, nor any other file at the top of its workspace. The backup's other files for this workspace are written, except where something else here stays.")).toBeInTheDocument();
    expect(screen.getByText("Main will work in a workspace that is already here. Of Main's own files, such as its role, and its skills, only what is missing there is added. Flows and Memory Spaces you import into that workspace are added or replaced as you chose for each.")).toBeInTheDocument();
    expect(screen.getByText("Kai will work in a workspace that is already here. Files in it that are also in the backup are replaced, except where something else here stays.")).toBeInTheDocument();
    expect(screen.getByText("The backup's workspace ‘Main files’ comes in as a workspace of its own, beside the one Main uses here. Look there for the files it brings.")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Nova's own files, such as its role, and its skills are replaced by the backup's. That includes any file at the top of its workspace with the same name. Everything else in the workspace stays.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "The flow ‘Invites’ from this backup uses the same folder as another flow here, ‘Digest’, and will replace it. To keep ‘Digest’, choose “Keep what's here” for ‘Invites’.",
      ),
    ).toBeInTheDocument();
    expect((screen.getByRole("button", { name: "Import" }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("an agent's own Memory Space when the agent has another one here", () => {
  it("stops the import in the review, naming the agent and the way out", async () => {
    renderReview(preview(), {
      ...plan([]),
      warnings: [{ code: "agent_memory_taken", sourceName: "Nova memory", agentName: "Nova", memoryName: "Notes", blocking: true }],
    });
    await screen.findByText("Will be created");
    fireEvent.click(screen.getByRole("button", { name: "Review exact plan" }));
    expect(await screen.findByText("Nova already has its own Memory Space here, ‘Notes’, and an agent can have only one. To import the rest, leave out the Memory Space ‘Nova memory’ from this backup.")).toBeInTheDocument();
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

describe("the merge review's chat kind filter", () => {
  const originalHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
  const originalWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");

  beforeAll(() => {
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 320 });
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 600 });
  });

  afterAll(() => {
    if (originalHeight) Object.defineProperty(HTMLElement.prototype, "offsetHeight", originalHeight);
    if (originalWidth) Object.defineProperty(HTMLElement.prototype, "offsetWidth", originalWidth);
  });

  const MIXED_ITEMS: ImportItem[] = [
    { type: "agent", id: "a1", name: "Alpha", action: "new", missing: [], addedBy: "selection", dependencyReason: null },
    {
      type: "chat",
      id: "agent:main:aa:user-1",
      name: "Launch notes",
      action: "new",
      missing: [],
      addedBy: "selection",
      dependencyReason: null,
      chatKind: "user",
    },
    {
      type: "chat",
      id: "agent:main:subagent:h1",
      name: "Research worker",
      action: "new",
      missing: [],
      addedBy: "selection",
      dependencyReason: null,
      chatKind: "helper",
    },
    {
      type: "chat",
      id: "agent:main:cron:nightly:run:r1",
      name: "Nightly summary",
      action: "new",
      missing: [],
      addedBy: "selection",
      dependencyReason: null,
      chatKind: "cron",
    },
  ];

  function renderWithItems(summary: ImportPreviewSummary, items: ImportItem[], planned?: ImportPlanResponse) {
    const itemRequests: ImportItemsRequest[] = [];
    const planRequests: ImportPlanRequest[] = [];
    state.gateway = fakeGateway({
      "backup.import.items": (params) => {
        const req = params as unknown as ImportItemsRequest;
        itemRequests.push(req);
        const excluded = new Set(req.filter?.excludeChatKinds ?? []);
        const filtered = items.filter((item) => {
          if (req.filter?.type && item.type !== req.filter.type) return false;
          if (item.type === "chat" && item.chatKind && excluded.has(item.chatKind)) return false;
          return true;
        });
        return { items: filtered, nextCursor: null, total: filtered.length };
      },
      "backup.import.plan": (params) => {
        const req = params as unknown as ImportPlanRequest;
        planRequests.push(req);
        return (
          planned ?? {
            planDigest: "d-kinds",
            counts: { create: 2, overwrite: 0, keep: 0, skip: 0, memberships: 0, foldSourceConnections: 0 },
            warnings: [],
            createdProjects: [],
            excludedChatKinds: { cron: 1 },
          }
        );
      },
    });
    render(
      <MemoryRouter>
        <ImportsPanel importId="imp-kinds" preview={summary} askReauth={async () => ({ password: "pw" })} onApplied={() => undefined} />
      </MemoryRouter>,
    );
    return { itemRequests, planRequests };
  }

  it("omits the three chat kind checkboxes when the backup holds no chats", async () => {
    renderReview(preview(), plan([]));
    expect(await screen.findByText("Alpha")).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Chats" })).not.toBeInTheDocument();
  });

  it("shows the three kind checkboxes, filters the list, labels chat rows and sends exceptChatKinds to the plan", async () => {
    const { itemRequests, planRequests } = renderWithItems(
      preview({
        summary: {
          sourceRuntimeVersion: "0.3.280",
          sourceInstanceLabel: null,
          counts: { agent: 1, chat: 3 },
          restoredBytes: 1,
          hasInstanceEntity: false,
          includesSecrets: false,
          encrypted: false,
        },
        counts: { new: 4, collision: 0, missingDep: 0 },
        projectMappings: [],
        projects: [],
        chatKindCounts: { user: 1, helper: 1, cron: 1 },
      }),
      MIXED_ITEMS,
    );

    expect(await screen.findByText("Nightly summary")).toBeInTheDocument();
    expect(screen.getByText("User chat")).toBeInTheDocument();
    expect(screen.getByText("Helper chat")).toBeInTheDocument();
    expect(screen.getByText("Cron run")).toBeInTheDocument();

    const group = screen.getByRole("group", { name: "Chats" });
    const cronBox = within(group).getByRole("checkbox", { name: /Cron runs/ });
    expect(cronBox).toHaveAttribute("aria-checked", "true");

    fireEvent.click(cronBox);
    await waitFor(() => expect(screen.queryByText("Nightly summary")).not.toBeInTheDocument());
    expect(screen.getByText("Launch notes")).toBeInTheDocument();
    expect(screen.getByText("Research worker")).toBeInTheDocument();
    expect(itemRequests.at(-1)?.filter?.excludeChatKinds).toEqual(["cron"]);
    expect(screen.getByText(/3 of 4 selected · leaving out 1 cron run/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Review exact plan" }));
    expect(await screen.findByText("Leaves out 1 cron run.")).toBeInTheDocument();
    expect(planRequests.at(-1)?.resolution.exceptChatKinds).toEqual(["cron"]);
  });

  it("shows all chats left out and disables planning when every chat kind is unticked in a chat-only backup", async () => {
    const onlyChats = MIXED_ITEMS.filter((item) => item.type === "chat");
    renderWithItems(
      preview({
        summary: {
          sourceRuntimeVersion: "0.3.280",
          sourceInstanceLabel: null,
          counts: { chat: 3 },
          restoredBytes: 1,
          hasInstanceEntity: false,
          includesSecrets: false,
          encrypted: false,
        },
        counts: { new: 3, collision: 0, missingDep: 0 },
        projectMappings: [],
        projects: [],
        chatKindCounts: { user: 1, helper: 1, cron: 1 },
      }),
      onlyChats,
    );

    expect(await screen.findByText("Launch notes")).toBeInTheDocument();
    const group = screen.getByRole("group", { name: "Chats" });
    fireEvent.click(within(group).getByRole("checkbox", { name: /User chats/ }));
    fireEvent.click(within(group).getByRole("checkbox", { name: /Helper chats/ }));
    fireEvent.click(within(group).getByRole("checkbox", { name: /Cron runs/ }));

    expect(await screen.findByText("All chats are left out.")).toBeInTheDocument();
    expect((screen.getByRole("button", { name: "Review exact plan" }) as HTMLButtonElement).disabled).toBe(true);
  });
});
