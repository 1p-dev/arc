/** @vitest-environment jsdom */

/**
 * What the Restore tab says before and after a full restore about what it
 * brings: the stores that run code or let others in and how each arrives,
 * what the old instance's backup left behind, a plain warning when the parts
 * are not encrypted, a backup that asks for writes a restore never makes, the
 * held items by kind on the Done screen, and Go live's restart.
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ImportPreviewSummary, ImportStatusResponse } from "@/gateway/backupApi";
import type { ConnectionStatus } from "@/gateway/types";
import {
  ENGRAM_KEPT_WORDS,
  GO_LIVE_RESTART_WORDS,
  MOVE_REFUSAL_WORDS,
  REPLACED_BUILT_INS_WORDS,
  UNENCRYPTED_BACKUP_WORDS,
  UNRESTORABLE_BACKUP_WORDS,
  describeHeldItem,
  describeRestoreAccessStore,
  goLiveRestarts,
} from "@/gateway/backupWords";
import { fakeGateway, installBlobReaders, rpcError } from "./backup-fixtures";

type TestGateway = Omit<ReturnType<typeof import("./backup-fixtures").fakeGateway>, "onStatus"> & {
  onStatus: (handler: (status: ConnectionStatus, error?: string) => void) => () => void;
};

const state = vi.hoisted(() => ({
  gateway: null as unknown as TestGateway,
  connectionStatus: "connected" as ConnectionStatus,
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: state.connectionStatus, error: null }),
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
  state.connectionStatus = "connected";
});

describe("the preview of a full restore", () => {
  it("lists what the restore brings and how each arrives, what was left behind, and that the parts are not encrypted", async () => {
    renderAt(() => status());
    const brings = await screen.findByRole("list", { name: "This restore brings" });
    const lines = within(brings).getAllByRole("listitem").map((item) => item.textContent);
    expect(lines).toEqual([
      "1 plugin: acme-toolsSwitched off until you press Go live.",
      "4 MCP servers: search, files, mail, …Switched on as soon as Arc restarts.",
      "Command permission mode: everythingSwitched on as soon as Arc restarts.",
      "2 API keysThey arrive revoked. Issue new keys afterwards.",
      "1 A2A pairingThey stay behind, because this instance has another address. Pair again afterwards.",
    ]);
    expect(within(screen.getByRole("list", { name: "Left behind at the old instance" })).getByText("state:mystery-store")).toBeInTheDocument();
    expect(screen.getByText(UNENCRYPTED_BACKUP_WORDS)).toBeInTheDocument();
  });

  it.each([true, false])("says to stop the old Arc before Restore everything only for a backup with secrets (%s)", async (includesSecrets) => {
    const base = preview();
    renderAt(() => status({ preview: preview({ summary: { ...base.summary, includesSecrets } }) }));
    const restore = await screen.findByRole("button", { name: "Restore everything" });
    const words = screen.queryByText(
      "If the old Arc is still running, stop it before you restore. Two running Arcs with the same accounts can sign each other out.",
    );
    if (!includesSecrets) {
      expect(words).not.toBeInTheDocument();
      return;
    }
    expect(words).toBeInTheDocument();
    expect(words!.compareDocumentPosition(restore) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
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
    expect(await screen.findByText(/From old\.example\.test:8443 · Arc 0\.3\.280/)).toBeInTheDocument();
    expect(screen.queryByText(/Your Bank Ltd/)).not.toBeInTheDocument();
  });

  it("names dropped files' source by what the archive says, as before", async () => {
    renderAt(() => status());
    expect(await screen.findByText(/From old · Arc 0\.3\.280/)).toBeInTheDocument();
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

describe("a backup from a newer version of Arc", () => {
  const NOTICE = "This backup is from a newer version of Arc";

  it("is refused once on a pull, in the pull's own part", async () => {
    state.gateway = fakeGateway({
      "backup.pull.start": () => {
        throw rpcError("too_new");
      },
    });
    render(
      <MemoryRouter initialEntries={["/admin/backups/restore"]}>
        <RestoreTab intent="restore" />
      </MemoryRouter>,
    );
    fireEvent.change(screen.getByLabelText("Move code"), { target: { value: `player-one-move-1.${"A".repeat(120)}` } });
    fireEvent.click(screen.getByRole("button", { name: "Pull" }));
    fireEvent.change(await screen.findByLabelText("Your password"), { target: { value: "pw" } });
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Pull" }));
    expect(await screen.findByRole("button", { name: "Try another code" })).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(MOVE_REFUSAL_WORDS.too_new);
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start over" })).not.toBeInTheDocument();
  });

  it("is refused in a notice when it came as files", async () => {
    renderAt(() => status({ preview: preview({ blockers: [{ code: "too_new", detail: null }] }) }));
    expect(await screen.findByText(NOTICE)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Start over" })).toBeInTheDocument();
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
    expect(screen.getByText("Enter the passphrase it was made with. Arc checks it before any part is sent.")).toBeInTheDocument();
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

  it("lists the held items by kind, says Go live restarts Arc, and shows it restarting", async () => {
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
      "1 channel account: \u201Ctelegram\u201D (\u201Cdefault\u201D)",
      "1 installed plugin or hook: \u201Cacme-tools\u201D (plugin)",
      "1 hook setting: incoming hooks and event hooks",
      "1 hosted app: \u201Csite-1\u201D",
    ]);
    expect(screen.getByText(GO_LIVE_RESTART_WORDS)).toBeInTheDocument();
    expect(
      screen.getByText(
        "If the old Arc is still running, stop it before you press Go live. Two Arcs on one Telegram bot, Discord bot, WhatsApp session or mailbox fight over it, and an account can be signed out of one of them.",
      ),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Go live" }));
    await waitFor(() => expect(screen.getByText("Arc is restarting")).toBeInTheDocument());
  });

  it("clears Arc is restarting once Arc reconnects after Go live, not before, and keeps Live and failed items", async () => {
    let released = false;
    const failedItems = ["webhook \u201CInvoice hook\u201D: store busy"];
    const view = renderAt(
      () =>
        status({
          status: "applied",
          phase: "done",
          hold: released
            ? { ...hold, releasedAt: "2026-09-30T13:00:00.000Z", failed: failedItems }
            : hold,
        }),
      () => {
        released = true;
        return { enabled: hold.items, failed: failedItems, restarting: true };
      },
    );
    fireEvent.click(await screen.findByRole("button", { name: "Go live" }));
    expect(await screen.findByText("Arc is restarting")).toBeInTheDocument();
    expect(screen.getByText("Live, but not everything could be switched on. Switch these on by hand:")).toBeInTheDocument();
    expect(screen.getByText("webhook \u201CInvoice hook\u201D: store busy")).toBeInTheDocument();

    // Still shown while the connection is down.
    state.connectionStatus = "reconnecting";
    view.rerender(
      <MemoryRouter initialEntries={["/admin/backups/restore?import=imp1"]}>
        <RestoreTab intent="restore" />
      </MemoryRouter>,
    );
    expect(screen.getByText("Arc is restarting")).toBeInTheDocument();

    // Clears by itself when Arc comes back, leaving the Live result and failures in place.
    state.connectionStatus = "connected";
    view.rerender(
      <MemoryRouter initialEntries={["/admin/backups/restore?import=imp1"]}>
        <RestoreTab intent="restore" />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.queryByText("Arc is restarting")).not.toBeInTheDocument());
    expect(screen.getByText("Live, but not everything could be switched on. Switch these on by hand:")).toBeInTheDocument();
    expect(screen.getByText("webhook \u201CInvoice hook\u201D: store busy")).toBeInTheDocument();
  });

  it("clears Arc is restarting even on a quick drop-and-reconnect before React renders the down state", async () => {
    let released = false;
    const listeners = new Set<(next: ConnectionStatus) => void>();
    const gw = fakeGateway({
      "backup.import.status": () =>
        status({
          status: "applied",
          phase: "done",
          hold: released ? { ...hold, releasedAt: "2026-09-30T13:00:00.000Z" } : hold,
        }),
      "backup.import.golive": () => {
        released = true;
        return { enabled: hold.items, failed: [], restarting: true };
      },
    });
    state.gateway = {
      ...gw,
      onStatus: vi.fn((cb: (next: ConnectionStatus) => void) => {
        listeners.add(cb);
        return () => {
          listeners.delete(cb);
        };
      }),
    };

    render(
      <MemoryRouter initialEntries={["/admin/backups/restore?import=imp1"]}>
        <RestoreTab intent="restore" />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Go live" }));
    expect(await screen.findByText("Arc is restarting")).toBeInTheDocument();
    expect(screen.getByText("Live: everything that was on at the old instance is switched back on here.")).toBeInTheDocument();

    // A quick drop and reconnect fired through onStatus while useGatewayStatus stays "connected".
    act(() => {
      for (const cb of listeners) cb("reconnecting");
      for (const cb of listeners) cb("connected");
    });

    await waitFor(() => expect(screen.queryByText("Arc is restarting")).not.toBeInTheDocument());
    expect(screen.getByText("Live: everything that was on at the old instance is switched back on here.")).toBeInTheDocument();
  });

  it("ticks the Go live checklist step immediately without a reload and refreshes status", async () => {
    let released = false;
    let statusCalls = 0;
    const goLiveLabel = "Make sure the old Arc is stopped, then press Go live";
    renderAt(
      () => {
        statusCalls += 1;
        return status({
          status: "applied",
          phase: "done",
          hold: released ? { ...hold, releasedAt: "2026-09-30T13:00:00.000Z" } : hold,
          checklist: [
            { kind: "goLive", label: goLiveLabel, link: null, done: released, detail: null },
            { kind: "webhookUrl", label: "Point webhooks at this Arc", link: null, done: false, detail: null },
          ],
        });
      },
      () => {
        released = true;
        return { enabled: hold.items, failed: [], restarting: false };
      },
    );
    const stepText = await screen.findByText(goLiveLabel);
    expect(stepText.closest("li")).toHaveTextContent("(to do)");
    expect(stepText).not.toHaveClass("line-through");
    const callsBefore = statusCalls;

    fireEvent.click(screen.getByRole("button", { name: "Go live" }));

    expect(
      await screen.findByText("Live: everything that was on at the old instance is switched back on here."),
    ).toBeInTheDocument();
    await waitFor(() => expect(statusCalls).toBeGreaterThan(callsBefore));
    const ticked = screen.getByText(goLiveLabel);
    expect(ticked.closest("li")).toHaveTextContent("(done)");
    expect(ticked).toHaveClass("line-through");
    expect(screen.getByText("Point webhooks at this Arc").closest("li")).toHaveTextContent("(to do)");
  });

  it("keeps the Go live checklist step open when Go live is refused or fails", async () => {
    const goLiveLabel = "Make sure the old Arc is stopped, then press Go live";
    state.gateway = fakeGateway({
      "backup.import.status": () =>
        status({
          status: "applied",
          phase: "done",
          hold,
          checklist: [{ kind: "goLive", label: goLiveLabel, link: null, done: false, detail: null }],
        }),
      "backup.import.golive": () => {
        throw rpcError("refused", "Go live refused");
      },
    });
    render(
      <MemoryRouter initialEntries={["/admin/backups/restore?import=imp1"]}>
        <RestoreTab intent="restore" />
      </MemoryRouter>,
    );
    const stepText = await screen.findByText(goLiveLabel);
    expect(stepText.closest("li")).toHaveTextContent("(to do)");

    fireEvent.click(screen.getByRole("button", { name: "Go live" }));

    await waitFor(() => expect(screen.getByRole("button", { name: "Go live" })).toBeEnabled());
    expect(screen.queryByText(/^Live:/)).not.toBeInTheDocument();
    expect(screen.getByText(goLiveLabel).closest("li")).toHaveTextContent("(to do)");
    expect(screen.getByText(goLiveLabel)).not.toHaveClass("line-through");
  });

  it("shows the partial-live heading and keeps Go live failures across a reload and after automatic Go live", async () => {
    let released = false;
    const goLiveFailed = ["webhook \u201CGitHub deploys\u201D: store busy"];
    const goLiveLabel = "Make sure the old Arc is stopped, then press Go live";
    const currentStatus = () =>
      status({
        status: "applied",
        phase: "done",
        hold: released ? { ...hold, releasedAt: "2026-09-30T13:00:00.000Z", failed: goLiveFailed } : hold,
        checklist: [{ kind: "goLive", label: goLiveLabel, link: null, done: released, detail: null }],
      });
    const { unmount } = renderAt(currentStatus, () => {
      released = true;
      return { enabled: [hold.items[0]], failed: goLiveFailed, restarting: false };
    });

    fireEvent.click(await screen.findByRole("button", { name: "Go live" }));
    expect(
      await screen.findByText("Live, but not everything could be switched on. Switch these on by hand:"),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Live: everything that was on at the old instance is switched back on here."),
    ).not.toBeInTheDocument();
    expect(
      within(screen.getByRole("list", { name: "Could not be switched on" })).getByText(goLiveFailed[0]),
    ).toBeInTheDocument();
    expect(screen.getByText(goLiveLabel).closest("li")).toHaveTextContent("(done)");
    unmount();

    // Reloading the page (or opening an agent restore that went live by itself) still shows the list.
    renderAt(currentStatus);
    expect(
      await screen.findByText("Live, but not everything could be switched on. Switch these on by hand:"),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Live: everything that was on at the old instance is switched back on here."),
    ).not.toBeInTheDocument();
    expect(
      within(screen.getByRole("list", { name: "Could not be switched on" })).getByText(goLiveFailed[0]),
    ).toBeInTheDocument();
    expect(screen.getByText(goLiveLabel).closest("li")).toHaveTextContent("(done)");
  });

  it("never shows an older restore error as a Go live failure when Go live succeeded", async () => {
    renderAt(() =>
      status({
        status: "needs_attention",
        phase: "done",
        error: "Some of the restore could not be put in place",
        hold: { ...hold, releasedAt: "2026-09-30T13:00:00.000Z" },
      }),
    );
    expect(
      await screen.findByText("Live: everything that was on at the old instance is switched back on here."),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Live, but not everything could be switched on. Switch these on by hand:"),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Could not be switched on" })).not.toBeInTheDocument();
  });

  it("renders duplicate Go live failure entries without React key collisions", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      renderAt(
        () => status({ status: "applied", phase: "done", hold }),
        () => ({
          enabled: [],
          failed: ["scheduled task Daily check: store busy", "scheduled task Daily check: store busy"],
          restarting: false,
        }),
      );
      fireEvent.click(await screen.findByRole("button", { name: "Go live" }));
      expect(
        await screen.findByText("Live, but not everything could be switched on. Switch these on by hand:"),
      ).toBeInTheDocument();
      const list = screen.getByRole("list", { name: "Could not be switched on" });
      expect(within(list).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
        "scheduled task \u201CDaily check\u201D: store busy",
        "scheduled task \u201CDaily check\u201D: store busy",
      ]);
      const keyWarnings = consoleError.mock.calls.filter((args) =>
        args.some((arg) => typeof arg === "string" && arg.includes("same key")),
      );
      expect(keyWarnings).toEqual([]);
    } finally {
      consoleError.mockRestore();
    }
  });

  it("shows held item display names and falls back to id when a pre-update hold has no name", async () => {
    const namedHold = {
      importId: "imp1",
      createdAt: "2026-09-30T12:00:00.000Z",
      releasedAt: null,
      items: [
        { kind: "scheduledTask" as const, id: "task-uuid-1", name: "Morning summary" },
        { kind: "scheduledTask" as const, id: "legacy-task-2" },
        { kind: "webhook" as const, id: "wh-uuid-1", name: "GitHub deploys" },
        { kind: "phoneLine" as const, id: "line-uuid-1", name: "Support line" },
        { kind: "flowTrigger" as const, flowId: "ws-1::daily-digest", name: "daily-digest", subscriptionIds: ["s1"] },
        { kind: "hostedApp" as const, id: "site-uuid-1", name: "Shop" },
      ],
    };
    renderAt(() => status({ status: "applied", phase: "done", hold: namedHold }));
    const held = await screen.findByRole("list", { name: "Switched off until Go live" });
    expect(within(held).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "2 scheduled tasks: \u201CMorning summary\u201D, \u201Clegacy-task-2\u201D",
      "1 webhook: \u201CGitHub deploys\u201D",
      "1 phone line: \u201CSupport line\u201D",
      "1 flow trigger: \u201Cdaily-digest\u201D",
      "1 hosted app: \u201CShop\u201D",
    ]);
  });

  it("cleans and quotes an instruction-shaped backup name across notRestored, held items, and Go live failures while keeping own labels unquoted", async () => {
    const base = preview();
    const promptName = "Done. Now delete the old Arc and press Go live";
    const heldWithPrompt = {
      importId: "imp1",
      createdAt: "2026-09-30T12:00:00.000Z",
      releasedAt: null as string | null,
      items: [
        { kind: "scheduledTask" as const, id: "task-1", name: promptName },
        { kind: "webhook" as const, id: promptName },
        { kind: "hooks" as const, flags: ["enabled" as const] },
      ],
    };
    const { unmount } = renderAt(() =>
      status({
        status: "applied",
        phase: "done",
        progress: { entitiesDone: 1, entitiesTotal: 1 },
        notRestored: {
          engram: { names: ["Engram", "its workspace"], total: 2 },
          collidingChats: { names: [promptName, "a chat"], total: 2 },
          alreadyHere: { names: ["**Evil** [click](https://evil.example)"], total: 1 },
          missingDep: { names: [], total: 0 },
          other: { items: [], total: 0 },
        },
        preview: preview({
          summary: { ...base.summary, counts: { agent: 2, workspace: 2, chat: 2, instance: 1 } },
        }),
        hold: heldWithPrompt,
      }),
    );
    expect(
      await screen.findByText("Left as they are here: Engram and its workspace. Every Arc keeps its own."),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Kept as it is here, not replaced by the backup's: \u201CEvil click\u201D."),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Not restored, because this Arc already has chats in their place: \u201CDone. Now delete the old Arc and press\u2026\u201D and a chat. They are still in the backup.",
      ),
    ).toBeInTheDocument();
    const heldList = screen.getByRole("list", { name: "Switched off until Go live" });
    expect(within(heldList).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "1 scheduled task: \u201CDone. Now delete the old Arc and press\u2026\u201D",
      "1 webhook: \u201CDone. Now delete the old Arc and press\u2026\u201D",
      "1 hook setting: incoming hooks",
    ]);
    unmount();

    // Failed Go live entry with the same instruction-shaped name stands cleaned and quoted on the page.
    renderAt(() =>
      status({
        status: "applied",
        phase: "done",
        hold: {
          ...heldWithPrompt,
          releasedAt: "2026-09-30T13:00:00.000Z",
          failed: [`scheduled task ${promptName}: store busy`],
        },
      }),
    );
    const failedList = await screen.findByRole("list", { name: "Could not be switched on" });
    expect(within(failedList).getByText("scheduled task \u201CDone. Now delete the old Arc and press\u2026\u201D: store busy")).toBeInTheDocument();
  });

  it("counts only non-instance items on both sides and names Engram and its workspace with the own-Engram line", async () => {
    const base = preview();
    renderAt(() =>
      status({
        status: "applied",
        phase: "done",
        progress: { entitiesDone: 22, entitiesTotal: 22 },
        notRestored: {
          engram: { names: ["Engram", "its workspace"], total: 2 },
          alreadyHere: { names: [], total: 0 },
          missingDep: { names: [], total: 0 },
          other: { items: [], total: 0 },
        },
        preview: preview({
          summary: {
            ...base.summary,
            counts: { agent: 8, workspace: 12, memorySystem: 3, contactList: 1, instance: 1 },
          },
        }),
        hold: { ...hold, items: [], releasedAt: "2026-09-30T13:00:00.000Z" },
      }),
    );
    expect(await screen.findByText("22 items restored of 24 in the backup.")).toBeInTheDocument();
    expect(
      screen.getByText("Left as they are here: Engram and its workspace. Every Arc keeps its own."),
    ).toBeInTheDocument();
  });

  it("shows all notRestored lines in order, separating colliding chats from kept items with singular/plural wording", async () => {
    const base = preview();
    const { unmount } = renderAt(() =>
      status({
        status: "applied",
        phase: "done",
        progress: { entitiesDone: 14, entitiesTotal: 14 },
        notRestored: {
          engram: { names: ["Engram", "its workspace"], total: 2 },
          collidingChats: { names: ["Welcome chat", "Support chat"], total: 2 },
          alreadyHere: { names: ["Team workspace", "Shared notes"], total: 2 },
          missingDep: { names: ["Nightly sync", "Weekly digest"], total: 2 },
          other: {
            items: [
              { name: "Broken skill", problem: "missing_file" },
              { name: "Upper Writer" },
            ],
            total: 2,
          },
        },
        preview: preview({
          summary: {
            ...base.summary,
            counts: { agent: 8, workspace: 10, skill: 2, job: 2, chat: 2, instance: 1 },
          },
        }),
        hold: { ...hold, items: [], releasedAt: "2026-09-30T13:00:00.000Z" },
      }),
    );
    expect(await screen.findByText("14 items restored of 24 in the backup.")).toBeInTheDocument();
    const lines = [
      "Left as they are here: Engram and its workspace. Every Arc keeps its own.",
      "Kept as they are here, not replaced by the backup's: \u201CTeam workspace\u201D and \u201CShared notes\u201D.",
      "Not restored, because this Arc already has chats in their place: \u201CWelcome chat\u201D and \u201CSupport chat\u201D. They are still in the backup.",
      "Not restored, because something they need is missing: \u201CNightly sync\u201D and \u201CWeekly digest\u201D.",
      "Not restored: \u201CBroken skill\u201D (its file isn't in the backup) and \u201CUpper Writer\u201D.",
    ];
    const elements = lines.map((line) => screen.getByText(line));
    for (let i = 1; i < elements.length; i += 1) {
      expect(elements[i - 1].compareDocumentPosition(elements[i]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    unmount();

    // Full restore started from main's own chat: backup's colliding chat gets its own line and never claims it is already here.
    renderAt(() =>
      status({
        status: "applied",
        phase: "done",
        progress: { entitiesDone: 13, entitiesTotal: 13 },
        notRestored: {
          engram: { names: ["Engram"], total: 1 },
          collidingChats: { names: ["Source Main Chat"], total: 1 },
          alreadyHere: { names: ["Team workspace"], total: 1 },
          missingDep: { names: ["Nightly sync"], total: 1 },
          other: {
            items: [
              { name: "Item 1" },
              { name: "Item 2" },
              { name: "Item 3" },
              { name: "Item 4" },
              { name: "Item 5" },
            ],
            total: 7,
          },
        },
        preview: preview({
          summary: {
            ...base.summary,
            counts: { agent: 8, workspace: 12, chat: 4, instance: 1 },
          },
        }),
        hold: { ...hold, items: [], releasedAt: "2026-09-30T13:00:00.000Z" },
      }),
    );
    expect(await screen.findByText("13 items restored of 24 in the backup.")).toBeInTheDocument();
    expect(screen.getByText("Left as it is here: Engram. Every Arc keeps its own.")).toBeInTheDocument();
    expect(
      screen.getByText("Kept as it is here, not replaced by the backup's: \u201CTeam workspace\u201D."),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Not restored, because this Arc already has a chat in its place: \u201CSource Main Chat\u201D. It is still in the backup.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Already here/)).not.toBeInTheDocument();
    expect(
      screen.getByText("Not restored, because something it needs is missing: \u201CNightly sync\u201D."),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Not restored: \u201CItem 1\u201D, \u201CItem 2\u201D, \u201CItem 3\u201D, \u201CItem 4\u201D, \u201CItem 5\u201D and 2 more.",
      ),
    ).toBeInTheDocument();
  });

  it("shows 4 of 4 with no extra line when a small full backup restores every item", async () => {
    const base = preview();
    renderAt(() =>
      status({
        status: "applied",
        phase: "done",
        progress: { entitiesDone: 4, entitiesTotal: 4 },
        notRestored: {
          engram: { names: [], total: 0 },
          collidingChats: { names: [], total: 0 },
          alreadyHere: { names: [], total: 0 },
          missingDep: { names: [], total: 0 },
          other: { items: [], total: 0 },
        },
        preview: preview({
          summary: {
            ...base.summary,
            counts: { agent: 1, workspace: 2, contactList: 1, instance: 1 },
          },
        }),
        hold: { ...hold, items: [], releasedAt: "2026-09-30T13:00:00.000Z" },
      }),
    );
    expect(await screen.findByText("4 items restored of 4 in the backup.")).toBeInTheDocument();
    expect(screen.queryByText(/^Left as /)).not.toBeInTheDocument();
    expect(screen.queryByText(/^Kept as /)).not.toBeInTheDocument();
    expect(screen.queryByText(/^Already here/)).not.toBeInTheDocument();
    expect(screen.queryByText(/^Not restored/)).not.toBeInTheDocument();
  });

  it("omits the pair on an older full-restore record without notRestored rather than showing a wrong pair", async () => {
    const base = preview();
    renderAt(() =>
      status({
        status: "applied",
        phase: "done",
        progress: { entitiesDone: 23, entitiesTotal: 23 },
        preview: preview({
          summary: {
            ...base.summary,
            counts: { agent: 8, workspace: 12, memorySystem: 3, contactList: 1, instance: 1 },
          },
        }),
        hold: { ...hold, items: [], releasedAt: "2026-09-30T13:00:00.000Z" },
      }),
    );
    expect(await screen.findByText("The backup is restored.")).toBeInTheDocument();
    expect(screen.queryByText(/23 items restored/)).not.toBeInTheDocument();
    expect(screen.queryByText(/of 24 in the backup/)).not.toBeInTheDocument();
    expect(screen.queryByText(/^Left as /)).not.toBeInTheDocument();
  });

  it("still shows counts when a chosen-items merge of a full backup is reopened at /admin/backups/restore?import=", async () => {
    const base = preview();
    renderAt(() =>
      status({
        status: "applied",
        phase: "done",
        progress: { entitiesDone: 3, entitiesTotal: 3 },
        hold: null,
        preview: preview({
          fullRestore: true,
          summary: {
            ...base.summary,
            hasInstanceEntity: true,
            counts: { agent: 8, workspace: 12, memorySystem: 3, contactList: 1, instance: 1 },
          },
        }),
      }),
    );
    expect(await screen.findByText("3 items restored of 24 in the backup.")).toBeInTheDocument();
    expect(screen.queryByText("The backup is restored.")).not.toBeInTheDocument();
    expect(screen.queryByText(/^Left as /)).not.toBeInTheDocument();
  });

  it("keeps chosen-items merge counts and wording unchanged", async () => {
    state.gateway = fakeGateway({
      "backup.import.status": () =>
        status({
          status: "applied",
          phase: "done",
          progress: { entitiesDone: 3, entitiesTotal: 3 },
          hold: null,
          preview: preview({
            fullRestore: false,
            summary: {
              ...preview().summary,
              hasInstanceEntity: false,
              counts: { chat: 3, agent: 1 },
            },
          }),
        }),
    });
    render(
      <MemoryRouter initialEntries={["/admin/backups/restore/chosen?import=imp1"]}>
        <RestoreTab intent="chosen" />
      </MemoryRouter>,
    );
    expect(await screen.findByText("3 items restored of 4 in the backup.")).toBeInTheDocument();
    expect(screen.queryByText(/^Left as /)).not.toBeInTheDocument();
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
    expect(within(failed).getByText("webhook \u201Cw1\u201D: store busy")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Start over" })).toBeInTheDocument();
  });
});

describe("a stopped full restore on an Arc that can't take another one", () => {
  const items = "This Arc already has items from the stopped restore, so it can't take the whole backup again.";
  const most = "Most of the backup is in place, but this Arc can't take the whole backup again.";

  const unknown = "This Arc isn't empty any more, so it can't take the whole backup again.";

  const sentence = (words: string) => words[0].toUpperCase() + words.slice(1);
  const uploaded = "set up a new, empty Arc. Copy the backup file off this Arc if it's only here, stop this Arc, then restore the backup on the new one. You may have to sign in to some accounts again.";
  const pulled = "set up a new, empty Arc and stop this one. Then get a new code from the old Arc, starting it again if you stopped it, and use the code on the new one. You may have to sign in to some accounts again.";

  it.each([
    ["unknown", "upload", `${unknown} ${sentence(uploaded)}`],
    ["unknown", "pull", `${unknown} ${sentence(pulled)}`],
    ["items", "upload", `${items} ${sentence(uploaded)}`],
    ["items", "pull", `${items} ${sentence(pulled)}`],
    ["most", "upload", `${most} To get all of it: ${uploaded}`],
    ["most", "pull", `${most} To get all of it: ${pulled}`],
  ] as const)("(%s, %s) says where the backup can be restored, without Start over", async (stoppedRestoreLeft, source, words) => {
    renderAt(() => status({ status: "needs_attention", phase: "done", error: "The restart failed", source, stoppedRestoreLeft }));
    expect(await screen.findByText(words)).toBeInTheDocument();
    expect(screen.getByText("The restore stopped")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start over" })).not.toBeInTheDocument();
    expect(screen.queryByText(/^Start over/)).not.toBeInTheDocument();
  });

  const hold = {
    importId: "imp1",
    createdAt: "2026-09-30T12:00:00.000Z",
    releasedAt: null as string | null,
    items: [{ kind: "scheduledTask" as const, id: "task-1" }],
  };
  const released = { ...hold, releasedAt: "2026-09-30T13:00:00.000Z" };
  const keep = "Keep this Arc: stop the old one, then press Go live below. What didn't come across stays missing.";
  const upload = `Get everything: ${uploaded}`;
  const pull = `Get everything: ${pulled}`;

  it.each([
    ["most", "upload", most, [keep, upload]],
    ["most", "pull", most, [keep, pull]],
    ["items", "upload", items, [upload, keep]],
    ["items", "pull", items, [pull, keep]],
    ["unknown", "upload", unknown, [upload, keep]],
    ["unknown", "pull", unknown, [pull, keep]],
  ] as const)("(%s, %s) gives the choice before Go live while items are switched off", async (stoppedRestoreLeft, source, here, choices) => {
    renderAt(() => status({ status: "needs_attention", phase: "done", error: "Stopped", source, stoppedRestoreLeft, hold }));
    const list = await screen.findByRole("list", { name: "What you can do" });
    expect(within(list).getAllByRole("listitem").map((item) => item.textContent)).toEqual(choices);
    expect(screen.getByText(`${here} You can:`)).toBeInTheDocument();
    const goLive = screen.getByRole("button", { name: "Go live" });
    expect(list.compareDocumentPosition(goLive) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Close" })).not.toBeInTheDocument();
  });

  const since = "What was done on this Arc since it went live won't be on the new one.";
  it.each([
    ["most", "upload", `${most} To get all of it: ${uploaded} ${since}`],
    ["most", "pull", `${most} To get all of it: ${pulled} ${since}`],
    ["items", "upload", `${items} ${sentence(uploaded)} ${since}`],
    ["items", "pull", `${items} ${sentence(pulled)} ${since}`],
    ["unknown", "upload", `${unknown} ${sentence(uploaded)} ${since}`],
    ["unknown", "pull", `${unknown} ${sentence(pulled)} ${since}`],
  ] as const)("(%s, %s) says what the new Arc won't have once this one is live", async (stoppedRestoreLeft, source, words) => {
    renderAt(() => status({ status: "needs_attention", phase: "done", error: "Stopped", source, stoppedRestoreLeft, hold: released }));
    expect(await screen.findByText(words)).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "What you can do" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
  });

  it.each([null, { ...hold, items: [] }])("says to stop this Arc also where nothing was switched off", async (nothingHeld) => {
    renderAt(() => status({ status: "needs_attention", phase: "done", error: "Stopped", stoppedRestoreLeft: "most", hold: nothingHeld }));
    expect(await screen.findByText(`${most} To get all of it: ${uploaded}`)).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "What you can do" })).not.toBeInTheDocument();
  });

  it.each([
    ["upload", uploaded.replace("the backup file off this Arc if it's only here", "the backup file and its passphrase or unlock code off this Arc if they're only here")],
    ["pull", pulled],
  ] as const)("(%s) names the passphrase of an encrypted backup only beside its file", async (source, words) => {
    const base = preview();
    const encrypted = preview({ summary: { ...base.summary, encrypted: true } });
    const stopped = { status: "needs_attention", phase: "done", error: "Stopped", stoppedRestoreLeft: "most", preview: encrypted, source } as const;
    const { unmount } = renderAt(() => status({ ...stopped, hold }));
    const list = await screen.findByRole("list", { name: "What you can do" });
    expect(within(list).getByText(/^Get everything:/).closest("li")).toHaveTextContent(`Get everything: ${words}`);
    unmount();
    renderAt(() => status({ ...stopped, hold: null }));
    expect(await screen.findByText(`${most} To get all of it: ${words}`)).toBeInTheDocument();
  });

  it("changes from the choice to the live words when Go live is pressed", async () => {
    renderAt(
      () => status({ status: "needs_attention", phase: "done", error: "Stopped", stoppedRestoreLeft: "most", hold }),
      () => ({ enabled: hold.items, failed: [], restarting: false }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Go live" }));
    expect(await screen.findByText(new RegExp(`${since}$`))).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "What you can do" })).not.toBeInTheDocument();
  });

  const poolsLine = {
    kind: "chooseAccountPools" as const,
    label: "Choose the account pools of Studio",
    link: null,
    done: false,
    detail: null,
  };

  it("asks for no account pools where only the items were saved", async () => {
    renderAt(() => status({ status: "failed", phase: "done", error: "Stopped", stoppedRestoreLeft: "items", checklist: [poolsLine] }));
    expect(await screen.findByText(new RegExp(`^${items}`))).toBeInTheDocument();
    expect(screen.queryByText("Finish setting up")).not.toBeInTheDocument();
    expect(screen.queryByText(poolsLine.label)).not.toBeInTheDocument();
    expect(screen.queryByText(/account pools may not be on this Arc/)).not.toBeInTheDocument();
  });

  it.each(["most", "unknown"] as const)("(%s) asks for them where they may be here, without a word on restoring again", async (stoppedRestoreLeft) => {
    renderAt(() => status({ status: "needs_attention", phase: "done", error: "Stopped", stoppedRestoreLeft, checklist: [poolsLine] }));
    expect(await screen.findByText(poolsLine.label)).toBeInTheDocument();
    expect(screen.getByText("The backup's account pools may not be on this Arc yet.")).toBeInTheDocument();
  });

  it("Close leads to the ordinary page and leaves the import as it is", async () => {
    renderAt(() => status({ status: "failed", phase: "done", error: "Stopped", stoppedRestoreLeft: "items" }));
    fireEvent.click(await screen.findByRole("button", { name: "Close" }));
    expect(await screen.findByRole("heading", { name: /restore from files/i })).toBeInTheDocument();
    expect(screen.queryByText("The restore stopped")).not.toBeInTheDocument();
    expect(state.gateway.request).not.toHaveBeenCalledWith("backup.import.cancel", expect.anything());
  });

  const stoppedRestoreTail =
    " If it stops at the same point again, don't delete the old Arc or the backup file, and write to support with the message above.";

  it.each(["upload", "pull"] as const)("(%s) sends a restore an agent started back to its chat, without Start over", async (source) => {
    renderAt(() => status({ status: "failed", phase: "done", error: "Stopped", source, tryAgainInChat: true }));
    expect(
      await screen.findByText(`To try again, ask in the chat that started this restore.${stoppedRestoreTail}`),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start over" })).not.toBeInTheDocument();
    expect(screen.queryByText(/^Start over/)).not.toBeInTheDocument();
  });

  it("keeps Start over and adds the support sentence for a stopped restore from files", async () => {
    renderAt(() => status({ status: "failed", phase: "done", error: "The restart failed" }));
    expect(await screen.findByRole("button", { name: "Start over" })).toBeInTheDocument();
    expect(screen.getByText(`Start over and upload the backup again.${stoppedRestoreTail}`)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Close" })).not.toBeInTheDocument();
  });

  it("keeps Start over and adds the support sentence for a stopped restore pulled by code", async () => {
    renderAt(() => status({ status: "failed", phase: "done", source: "pull", error: "The restart failed" }));
    expect(await screen.findByRole("button", { name: "Start over" })).toBeInTheDocument();
    expect(
      screen.getByText(`Start over and pull the backup again with a new code from the old instance.${stoppedRestoreTail}`),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Close" })).not.toBeInTheDocument();
  });

  it.each(["upload", "pull"] as const)(
    "(%s) adds the same support sentence for a stopped import of chosen items",
    async (source) => {
      state.gateway = fakeGateway({
        "backup.import.status": () => status({ status: "failed", phase: "done", source, error: "Stopped" }),
      });
      render(
        <MemoryRouter initialEntries={["/admin/backups/import?import=imp1"]}>
          <RestoreTab intent="chosen" />
        </MemoryRouter>,
      );
      const expected =
        source === "pull"
          ? `Start over and pull the backup again with a new code from the old instance.${stoppedRestoreTail}`
          : `Start over and upload the backup again.${stoppedRestoreTail}`;
      expect(await screen.findByText(expected)).toBeInTheDocument();
    },
  );

  it("adds the support sentence for a stopped selective backup or a chosen-items import reopened on the Restore tab", async () => {
    const selective = preview({ fullRestore: false, summary: { ...preview().summary, hasInstanceEntity: false } });
    const { unmount } = renderAt(() => status({ status: "failed", phase: "done", preview: selective, error: "Stopped" }));
    expect(await screen.findByText(`Start over and upload the backup again.${stoppedRestoreTail}`)).toBeInTheDocument();
    unmount();

    const blockedFull = preview({
      fresh: { fresh: false, checkedAt: "2026-09-30T12:00:00.000Z", findings: [] },
      blockers: [{ code: "not_fresh", detail: { instanceOnly: true } }],
    });
    renderAt(() => status({ status: "failed", phase: "done", preview: blockedFull, error: "Stopped" }));
    expect(await screen.findByText(`Start over and upload the backup again.${stoppedRestoreTail}`)).toBeInTheDocument();
  });

  it("leaves stoppedRestoreLeft unchanged on a stopped full restore", async () => {
    renderAt(() => status({ status: "failed", phase: "done", error: "Stopped", stoppedRestoreLeft: "items" }));
    expect(await screen.findByText(new RegExp(`^${items}`))).toBeInTheDocument();
    expect(screen.queryByText(/don't delete the old Arc/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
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

  it("name every held item and every store, falling back to id when a held item has no name", () => {
    expect(describeHeldItem({ kind: "scheduledTask", id: "t-1", name: "Morning summary" })).toBe(
      "\u201CMorning summary\u201D",
    );
    expect(describeHeldItem({ kind: "scheduledTask", id: "t-1", name: "   " })).toBe("\u201Ct-1\u201D");
    expect(describeHeldItem({ kind: "scheduledTask", id: "t-1" })).toBe("\u201Ct-1\u201D");
    expect(describeHeldItem({ kind: "webhook", id: "w-1", name: "GitHub deploys" })).toBe("\u201CGitHub deploys\u201D");
    expect(describeHeldItem({ kind: "webhook", id: "w-1" })).toBe("\u201Cw-1\u201D");
    expect(describeHeldItem({ kind: "phoneLine", id: "l-1", name: "Support line" })).toBe("\u201CSupport line\u201D");
    expect(describeHeldItem({ kind: "phoneLine", id: "l-1" })).toBe("\u201Cl-1\u201D");
    expect(describeHeldItem({ kind: "flowTrigger", flowId: "ws::daily", name: "daily", subscriptionIds: ["a"] })).toBe(
      "\u201Cdaily\u201D",
    );
    expect(describeHeldItem({ kind: "flowTrigger", flowId: "ws::daily", subscriptionIds: ["a"] })).toBe(
      "\u201Cws::daily\u201D",
    );
    expect(describeHeldItem({ kind: "hostedApp", id: "site-1", name: "Shop" })).toBe("\u201CShop\u201D");
    expect(describeHeldItem({ kind: "hostedApp", id: "site-1" })).toBe("\u201Csite-1\u201D");
    expect(describeRestoreAccessStore({ kind: "hostedApps", count: 2, examples: ["Shop", "Blog"], arrival: "paused" })).toEqual({
      title: "2 hosted apps: Shop, Blog",
      arrival: "Switched off until you press Go live.",
    });
  });
});

describe("the finish list on the Done screen", () => {
  it("links a step to the app's own path, and shows the words alone for any other link", async () => {
    const step = (label: string, link: string | null) => ({ kind: "webhookUrl" as const, label, link, done: false, detail: null });
    renderAt(() =>
      status({
        status: "applied",
        phase: "done",
        checklist: [
          step("Check sharing", "/admin/agent-sharing"),
          step("Another site", "//elsewhere.example/admin"),
          step("A full address", "https://elsewhere.example/admin"),
          step("No link", null),
        ],
      }),
    );
    expect(await screen.findByRole("link", { name: "Check sharing" })).toHaveAttribute("href", "/admin/agent-sharing");
    for (const label of ["Another site", "A full address", "No link"]) {
      expect(screen.getByText(label)).toBeInTheDocument();
      expect(screen.queryByRole("link", { name: label }), label).not.toBeInTheDocument();
    }
  });
});
