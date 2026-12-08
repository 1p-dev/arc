/** @vitest-environment jsdom */

/**
 * What the Restore tab says before and after a full restore about what it
 * brings: the stores that run code or let others in and how each arrives,
 * what the old instance's backup left behind, a plain warning when the parts
 * are not encrypted, a backup that asks for writes a restore never makes, the
 * held items by kind on the Done screen, and Go live's restart.
 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ImportPreviewSummary, ImportStatusResponse } from "@/gateway/backupApi";
import {
  ENGRAM_KEPT_WORDS,
  GO_LIVE_RESTART_WORDS,
  REPLACED_BUILT_INS_WORDS,
  UNENCRYPTED_BACKUP_WORDS,
  UNRESTORABLE_BACKUP_WORDS,
  describeHeldItem,
  describeRestoreAccessStore,
  goLiveRestarts,
} from "@/gateway/backupWords";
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
vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => ({ projects: [], selectedProjectId: "p1", pinnedProjectIds: new Set() }) }));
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

function preview(overrides: Partial<ImportPreviewSummary> = {}): ImportPreviewSummary {
  return {
    summary: {
      sourceRuntimeVersion: "0.3.280",
      sourceInstanceLabel: "old",
      counts: { chat: 2, instance: 1 },
      restoredBytes: 1000,
      hasInstanceEntity: true,
      includesSecrets: false,
      encrypted: false,
    },
    fullRestore: true,
    fresh: { fresh: true, checkedAt: "2026-09-30T12:00:00.000Z" },
    blockers: [],
    counts: { new: 3, collision: 0, missingDep: 0 },
    projectMappings: [],
    requiresTargetProject: false,
    projects: [],
    brings: [
      { kind: "plugins", count: 1, examples: ["acme-tools"], arrival: "paused" },
      { kind: "mcpServers", count: 4, examples: ["search", "files", "mail"], arrival: "live" },
      { kind: "execPermissionMode", count: 1, examples: ["everything"], arrival: "live" },
      { kind: "apiKeys", count: 2, examples: [], arrival: "notRestored" },
      { kind: "a2aPairings", count: 1, examples: [], arrival: "notRestored" },
    ],
    leftBehind: ["state:mystery-store"],
    leftBehindCount: 1,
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

function renderAt(current: () => ImportStatusResponse, goLive?: () => unknown) {
  state.gateway = fakeGateway({
    "backup.import.status": () => current(),
    "backup.import.golive": () => (goLive ? goLive() : { enabled: [], failed: [], restarting: false }),
  });
  return render(
    <MemoryRouter initialEntries={["/admin/backups/restore?import=imp1"]}>
      <RestoreTab intent="restore" />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  state.gateway = fakeGateway({});
});

describe("the preview of a full restore", () => {
  it("lists what the restore brings and how each arrives, what was left behind, and that the parts are not encrypted", async () => {
    renderAt(() => status());
    const brings = await screen.findByRole("list", { name: "This restore brings" });
    const lines = within(brings).getAllByRole("listitem").map((item) => item.textContent);
    expect(lines).toEqual([
      "1 plugin: acme-toolsSwitched off until you press Go live.",
      "4 MCP servers: search, files, mail, …Switched on as soon as Player One restarts.",
      "Command permission mode: everythingSwitched on as soon as Player One restarts.",
      "2 API keysThey arrive revoked. Issue new keys afterwards.",
      "1 A2A pairingThey stay behind, because this instance has another address. Pair again afterwards.",
    ]);
    expect(within(screen.getByRole("list", { name: "Left behind at the old instance" })).getByText("state:mystery-store")).toBeInTheDocument();
    expect(screen.getByText(UNENCRYPTED_BACKUP_WORDS)).toBeInTheDocument();
  });

  it("shows the plain orphan-agent count on the full-restore preview when present", async () => {
    renderAt(() =>
      status({
        preview: preview({
          orphanAgentCounts: { chat: 38, workspace: 8 },
        }),
      }),
    );
    expect(
      await screen.findByText("38 chats and 8 workspaces from agents that no longer exist come in as they are."),
    ).toBeInTheDocument();
  });

  it("counts what it left behind beyond the names it lists", async () => {
    renderAt(() => status({ preview: preview({ leftBehind: ["state:mystery-store"], leftBehindCount: 250 }) }));
    expect(await screen.findByRole("list", { name: "Left behind at the old instance" })).toBeInTheDocument();
    expect(screen.getByText("And 249 more.")).toBeInTheDocument();
  });

  it("says nothing about encryption for encrypted parts, and lists nothing when nothing is brought", async () => {
    renderAt(() =>
      status({ preview: preview({ brings: [], leftBehind: [], leftBehindCount: 0, summary: { ...preview().summary, encrypted: true } }) }),
    );
    expect(await screen.findByRole("heading", { name: "Ready to restore" })).toBeInTheDocument();
    expect(screen.queryByText(UNENCRYPTED_BACKUP_WORDS)).not.toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "This restore brings" })).not.toBeInTheDocument();
  });

  it("says where a pulled backup comes from by the code's host, never by the name the archive gives itself, after a reload too", async () => {
    const labelled = preview({ summary: { ...preview().summary, sourceInstanceLabel: "Your Bank Ltd" } });
    renderAt(() => status({ source: "pull", sourceHost: "old.example.test:8443", preview: labelled }));
    expect(await screen.findByText(/From old\.example\.test:8443 · Player One 0\.3\.280/)).toBeInTheDocument();
    expect(screen.queryByText(/Your Bank Ltd/)).not.toBeInTheDocument();
  });

  it("names dropped files' source by what the archive says, as before", async () => {
    renderAt(() => status());
    expect(await screen.findByText(/From old · Player One 0\.3\.280/)).toBeInTheDocument();
  });

  it("refuses a backup that asks for writes a restore never makes, and offers Import chosen items", async () => {
    renderAt(() =>
      status({
        preview: preview({
          blockers: [{ code: "integrity", detail: { instanceOnly: true, problems: ["file: state:devices/paired.json"] } }],
        }),
      }),
    );
    expect(await screen.findByText("This backup can't be restored whole")).toBeInTheDocument();
    // Said in the notice and in the live region.
    expect(screen.getAllByText(UNRESTORABLE_BACKUP_WORDS, { exact: false })).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Restore everything" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Import chosen items" })).toBeInTheDocument();
  });
});

describe("the built-in items a full restore replaces", () => {
  const replacesBuiltIns = {
    agents: ["Main", "General"],
    memorySpaces: ["main-mem", "general-mem", "coordinator-mem"],
    contactLists: ["Main"],
    workspaces: ["Default"],
  };

  it("are listed by group before Restore everything, with Engram kept, and the password ask says so", async () => {
    const plans: unknown[] = [];
    state.gateway = fakeGateway({
      "backup.import.status": () => status({ preview: preview({ replacesBuiltIns }) }),
      "backup.import.plan": (params) => {
        plans.push(params);
        return { planDigest: "d1", counts: {}, warnings: [], createdProjects: [] };
      },
      "backup.import.apply": () => ({ started: true }),
    });
    render(
      <MemoryRouter initialEntries={["/admin/backups/restore?import=imp1"]}>
        <RestoreTab intent="restore" />
      </MemoryRouter>,
    );
    const list = await screen.findByRole("list", { name: "This restore replaces" });
    expect(within(list).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "Agents: Main and General, with their settings and files",
      "Memory: main-mem, general-mem and coordinator-mem",
      "Contacts: everyone in the Main list",
      "Workspaces: Default, with its files",
    ]);
    expect(screen.getByText(REPLACED_BUILT_INS_WORDS)).toBeInTheDocument();
    expect(screen.getByText(ENGRAM_KEPT_WORDS)).toBeInTheDocument();

    // The confirm stays an explicit action: the password ask names the replacement, and nothing is sent until it is answered.
    fireEvent.click(screen.getByRole("button", { name: "Restore everything" }));
    expect(await screen.findByText(/puts the backup's versions in place of the built-in items listed/)).toBeInTheDocument();
    expect(plans).toEqual([]);
    fireEvent.change(await screen.findByLabelText("Your password"), { target: { value: "pw" } });
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    await waitFor(() => expect(plans).toHaveLength(1));
    expect(plans[0]).toMatchObject({ resolution: { defaultCollision: "overwrite", selection: { mode: "all", except: [] } } });
  });

  it("says nothing of built-in items when the restore replaces none, or for a preview made before it was recorded", async () => {
    renderAt(() => status({ preview: preview({ replacesBuiltIns: { agents: [], memorySpaces: [], contactLists: [], workspaces: [] } }) }));
    expect(await screen.findByRole("heading", { name: "Ready to restore" })).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "This restore replaces" })).not.toBeInTheDocument();
    expect(screen.queryByText(ENGRAM_KEPT_WORDS)).not.toBeInTheDocument();
  });
});

describe("a backup with items that can't be restored", () => {
  it("names them on the preview and still offers the restore of everything else", async () => {
    renderAt(() =>
      status({
        preview: preview({
          itemProblems: [{ type: "skill", id: "notes-only", name: "notes-only", problem: "missing_file" }],
          itemProblemCount: 1,
        }),
      }),
    );
    const list = await screen.findByRole("list", { name: "Can't be restored" });
    expect(within(list).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "notes-only (shared skill): its file isn't in the backup",
    ]);
    expect(screen.getByText("1 item in this backup can't be restored")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Restore everything" })).toBeInTheDocument();
  });
});

describe("a check that stopped", () => {
  it("says why and checks again, rather than showing Checking for ever", async () => {
    let current = status({
      status: "staged",
      phase: "checking",
      preview: null,
      error: "master manifest not found in staged parts",
    });
    const previews = vi.fn(() => ({ started: true }));
    state.gateway = fakeGateway({
      "backup.import.status": () => current,
      "backup.import.preview": previews,
    });
    render(
      <MemoryRouter initialEntries={["/admin/backups/restore?import=imp1"]}>
        <RestoreTab intent="restore" />
      </MemoryRouter>,
    );
    expect(await screen.findByText("The backup couldn't be checked")).toBeInTheDocument();
    expect(screen.getByText("master manifest not found in staged parts")).toBeInTheDocument();
    expect(screen.queryByText("Checking the backup…")).not.toBeInTheDocument();
    // Opening the import asked for one check; Check again asks for another.
    await waitFor(() => expect(previews).toHaveBeenCalledTimes(1));
    current = status({ status: "previewing", phase: "previewing", preview: null });
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(previews).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("Checking the backup…")).toBeInTheDocument();
  });
});

describe("a restore whose passphrase Player One forgot", () => {
  it("asks for it the first time in first-time words, even when the runtime says it wants one", async () => {
    // No earlier unlock: `passphrase_required` alone is a first ask, a restart did not forget anything.
    renderAt(() => status({ status: "uploading", phase: "receiving", preview: null, errorCode: "passphrase_required" }));
    expect(await screen.findByText("This backup is encrypted")).toBeInTheDocument();
    expect(screen.getByText("Enter the passphrase it was made with. Player One checks it before any part is sent.")).toBeInTheDocument();
    expect(screen.queryByText(/passphrase again/)).not.toBeInTheDocument();
  });

  it("asks for it again in place after a restart, then checks the parts already here", async () => {
    let current = status({ status: "staged", phase: "checking", preview: null, errorCode: "passphrase_required", unlockedBefore: true });
    const previews = vi.fn(() => ({ started: true }));
    const unlocks = vi.fn((params: Record<string, unknown>) => {
      current = status({ status: "staged", phase: "checking", preview: null });
      return { unlocked: true, params };
    });
    state.gateway = fakeGateway({
      "backup.import.status": () => current,
      "backup.import.preview": previews,
      "backup.import.unlock": unlocks,
    });
    render(
      <MemoryRouter initialEntries={["/admin/backups/restore?import=imp1"]}>
        <RestoreTab intent="restore" />
      </MemoryRouter>,
    );
    // Unlocked before, and forgotten: the prompt says why it asks again.
    expect(await screen.findByText(/Enter its passphrase again to carry on/)).toBeInTheDocument();
    expect(screen.queryByText(/Enter the passphrase it was made with/)).not.toBeInTheDocument();
    expect(screen.queryByText("The backup couldn't be checked")).not.toBeInTheDocument();
    expect(previews).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Passphrase"), { target: { value: "the passphrase" } });
    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
    // Checked against the parts already here: no header from a dropped file.
    await waitFor(() => expect(unlocks).toHaveBeenCalledWith({ importId: "imp1", passphrase: "the passphrase" }));
    await waitFor(() => expect(previews).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Checking the backup…")).toBeInTheDocument();
  });
});

describe("an instance in use", () => {
  it("names what it already has, by kind and grouped", async () => {
    renderAt(() =>
      status({
        preview: preview({
          fresh: {
            fresh: false,
            checkedAt: "2026-10-01T10:00:00.000Z",
            findings: [
              { area: { kind: "entity", entityType: "chat" }, count: 12, examples: [] },
              { area: { kind: "store", censusKey: "config:channels", store: "channels" }, count: 2, examples: [] },
              { area: { kind: "store", censusKey: "path:state:team-chat.db", store: "teamChat" }, count: 808, examples: [] },
            ],
          },
          blockers: [{ code: "not_fresh", detail: { instanceOnly: true } }],
        }),
      }),
    );
    const list = await screen.findByRole("list", { name: "What this instance already has" });
    expect(within(list).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "Your work: 12 chats",
      "Accounts and keys: 2 messaging channel accounts",
      "Settings and history: 808 team chat threads",
    ]);
  });
});

describe("the Done screen of a full restore", () => {
  const hold = {
    importId: "imp1",
    createdAt: "2026-09-30T12:00:00.000Z",
    releasedAt: null,
    items: [
      { kind: "channelAccount" as const, channel: "telegram", accountId: "default" },
      { kind: "installedCode" as const, store: "plugins" as const, name: "acme-tools" },
      { kind: "hooks" as const, flags: ["enabled" as const, "internal.enabled" as const] },
      { kind: "hostedApp" as const, id: "site-1" },
    ],
  };

  it("lists the held items by kind, says Go live restarts Player One, and shows it restarting", async () => {
    let released = false;
    renderAt(
      () =>
        status({
          status: "applied",
          phase: "done",
          hold: released ? { ...hold, releasedAt: "2026-09-30T13:00:00.000Z" } : hold,
        }),
      () => {
        released = true;
        return { enabled: hold.items, failed: [], restarting: true };
      },
    );
    const held = await screen.findByRole("list", { name: "Switched off until Go live" });
    expect(within(held).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "1 channel account: telegram (default)",
      "1 installed plugin or hook: acme-tools (plugin)",
      "1 hook setting: incoming hooks and event hooks",
      "1 hosted app: site-1",
    ]);
    expect(screen.getByText(GO_LIVE_RESTART_WORDS)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Go live" }));
    await waitFor(() => expect(screen.getByText("Player One is restarting")).toBeInTheDocument());
  });
});

describe("a full restore that finished with steps to look at", () => {
  const hold = {
    importId: "imp1",
    createdAt: "2026-09-30T12:00:00.000Z",
    releasedAt: null,
    items: [
      { kind: "channelAccount" as const, channel: "telegram", accountId: "default" },
      { kind: "webhook" as const, id: "w1" },
    ],
  };

  it("offers Go live instead of Start over while it holds anything, then lists what could not be switched on", async () => {
    let released = false;
    renderAt(
      () =>
        status({
          status: "needs_attention",
          phase: "done",
          error: "Some of the restore could not be put in place",
          hold: released ? { ...hold, releasedAt: "2026-09-30T13:00:00.000Z" } : hold,
        }),
      () => {
        released = true;
        return { enabled: [hold.items[0]], failed: ["webhook w1: store busy"], restarting: false };
      },
    );
    expect(await screen.findByText("The restore stopped")).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Switched off until Go live" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start over" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Go live" }));
    const failed = await screen.findByRole("list", { name: "Could not be switched on" });
    expect(within(failed).getByText("webhook w1: store busy")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Start over" })).toBeInTheDocument();
  });
});

describe("the restore words", () => {
  it("say when Go live restarts: held plugins and hooks, or event hooks", () => {
    expect(goLiveRestarts([{ kind: "installedCode", store: "hooks", name: "x" }])).toBe(true);
    expect(goLiveRestarts([{ kind: "hooks", flags: ["internal.enabled"] }])).toBe(true);
    expect(goLiveRestarts([{ kind: "hooks", flags: ["enabled"] }, { kind: "webhook", id: "w" }])).toBe(false);
    expect(goLiveRestarts([{ kind: "secretProvider", name: "vault-cli" }])).toBe(true);
    expect(goLiveRestarts([{ kind: "a2aGrant", grantId: "g1" }])).toBe(false);
  });

  it("name every held item and every store", () => {
    expect(describeHeldItem({ kind: "flowTrigger", flowId: "ws::daily", subscriptionIds: ["a"] })).toBe("ws::daily");
    expect(describeRestoreAccessStore({ kind: "hostedApps", count: 2, examples: ["Shop", "Blog"], arrival: "paused" })).toEqual({
      title: "2 hosted apps: Shop, Blog",
      arrival: "Switched off until you press Go live.",
    });
  });
});
