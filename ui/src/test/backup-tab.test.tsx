/** @vitest-environment jsdom */

/**
 * The Backup tab: the estimate and the last backup, Include secrets and
 * Protect with a passphrase, the password re-check, one prepared backup of the
 * whole instance, and its download view in both modes. Download all clicks
 * each prepared link through the browser's download manager: no part is ever
 * fetched into the page, and no zip of zips is built.
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExportStatusResponse } from "@/gateway/backupApi";
import { fakeGateway, rpcError } from "./backup-fixtures";

const state = vi.hoisted(() => ({
  gateway: null as unknown as ReturnType<typeof import("./backup-fixtures").fakeGateway>,
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("sonner", () => ({ toast: state.toast }));

import BackupTab, { PreparedDownload } from "@/pages/backups/BackupTab";
import { FULL_BACKUP_SELECTION } from "@/pages/backups/full-backup";

const GB = 1024 ** 3;

function status(overrides: Partial<ExportStatusResponse> = {}): ExportStatusResponse {
  return {
    exportId: "e1",
    status: "ready",
    mode: "wholeSet",
    phase: "done",
    progress: { entitiesDone: 10, entitiesTotal: 10 },
    parts: [1, 2, 3].map((n) => ({
      partNumber: n,
      filename: `export-e1-part-00${n}.zip`,
      bytes: GB,
      sha256: "a".repeat(64),
      state: "ready" as const,
      downloadUrl: `/__files__/tok${n}/export-e1-part-00${n}.zip`,
    })),
    manifestUrl: "/__files__/tokm/export-e1.master-manifest.json",
    expiresAt: "2026-10-01T10:00:00.000Z",
    skipped: [],
    warnings: [],
    warningCount: 0,
    error: null,
    ...overrides,
  };
}

let starts: Array<Record<string, unknown>>;
let current: ExportStatusResponse;

function install(options: { fits?: boolean; latest?: boolean; start?: () => unknown } = {}) {
  starts = [];
  current = status();
  state.gateway = fakeGateway({
    "backup.export.estimate": () => ({
      counts: { chat: 5 },
      bytes: 5 * GB,
      archiveBytes: 4.2 * GB,
      partCount: 9,
      freeBytes: options.fits === false ? GB : 20 * GB,
      mode: "wholeSet",
      fits: options.fits ?? true,
    }),
    "backup.export.list": (params) => {
      expect(params).toMatchObject({ kind: "full", limit: 1 });
      return options.latest
        ? {
            items: [
              {
                exportId: "old1",
                kind: "full",
                createdAt: "2026-09-29T12:02:00.000Z",
                status: "expired",
                includesSecrets: false,
                encrypted: false,
                partCount: 9,
                totalBytes: 4 * GB,
                section: null,
                selection: FULL_BACKUP_SELECTION,
                expiresAt: null,
                error: null,
              },
            ],
            nextCursor: null,
            total: 1,
          }
        : { items: [], nextCursor: null, total: 0 };
    },
    "backup.export.start": (params) => {
      starts.push(params);
      if (options.start) return options.start();
      return { exportId: "e1", mode: "wholeSet" };
    },
    "backup.export.status": () => current,
  });
}

beforeEach(() => {
  install();
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function renderTab() {
  return render(
    <MemoryRouter>
      <BackupTab />
    </MemoryRouter>,
  );
}

async function enterPassword(value = "hunter2") {
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText("Your password"), { target: { value } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Prepare backup" }));
}

describe("the Backup tab", () => {
  it("states the size of everything and the last backup", async () => {
    install({ latest: true });
    renderTab();
    await waitFor(() => expect(screen.getByText(/About 4\.20 GB in 9 parts\./)).toBeInTheDocument());
    expect(screen.getByText(/Last backup:/)).toBeInTheDocument();
    expect(state.gateway.request).toHaveBeenCalledWith("backup.export.estimate", {
      scope: { kind: "instance" },
      selection: FULL_BACKUP_SELECTION,
      flags: { includeDependencies: true, includeWorkspaceFiles: true, includeSecrets: false, includeAgentSkills: true, skipOnError: true },
    });
  });

  it("selects every type and the instance itself, never the legacy snapshot", () => {
    expect(FULL_BACKUP_SELECTION).toMatchObject({ chats: "all", agents: "all", skills: "all", systemNotes: "all", instance: "all" });
    expect(FULL_BACKUP_SELECTION).not.toHaveProperty("projects");
  });

  it("prepares one backup of the instance after the password check, without a passphrase by default", async () => {
    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: "Download backup" }));
    await enterPassword();
    await waitFor(() => expect(starts).toHaveLength(1));
    expect(starts[0]).toEqual({
      scope: { kind: "instance" },
      selection: FULL_BACKUP_SELECTION,
      flags: { includeDependencies: true, includeWorkspaceFiles: true, includeSecrets: false, includeAgentSkills: true, skipOnError: true },
      reauth: { password: "hunter2" },
    });
  });

  it("asks for a passphrase with secrets, checks it, and warns that a lost one is a lost backup", async () => {
    renderTab();
    fireEvent.click(await screen.findByRole("checkbox", { name: /Include secrets/ }));
    expect(screen.getByText(/If you lose this passphrase, the backup cannot be opened/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Download backup" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Passphrase"), { target: { value: "short" } });
    expect(screen.getByText("Strength: Too short")).toBeInTheDocument();
    expect(screen.getByText("Use at least 8 characters.")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Passphrase"), { target: { value: "correct horse battery staple" } });
    fireEvent.change(screen.getByLabelText("Type it again"), { target: { value: "correct horse battery stapl" } });
    expect(screen.getAllByText("The two passphrases don't match.").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "Download backup" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Type it again"), { target: { value: "correct horse battery staple" } });
    expect(screen.getByText("Strength: Strong")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Download backup" }));
    await enterPassword();
    await waitFor(() => expect(starts).toHaveLength(1));
    expect(starts[0]).toMatchObject({
      flags: expect.objectContaining({ includeSecrets: true }),
      passphrase: "correct horse battery staple",
      reauth: { password: "hunter2" },
    });
  });

  it("offers Protect with a passphrase when secrets are off", async () => {
    renderTab();
    fireEvent.click(await screen.findByRole("checkbox", { name: /Protect with a passphrase/ }));
    fireEvent.change(screen.getByLabelText("Passphrase"), { target: { value: "a long enough one" } });
    fireEvent.change(screen.getByLabelText("Type it again"), { target: { value: "a long enough one" } });
    fireEvent.click(screen.getByRole("button", { name: "Download backup" }));
    await enterPassword();
    await waitFor(() => expect(starts).toHaveLength(1));
    expect(starts[0]).toMatchObject({ flags: expect.objectContaining({ includeSecrets: false }), passphrase: "a long enough one" });
  });

  it("words a refused password check", async () => {
    install({ start: () => { throw rpcError("reauth_failed"); } });
    renderTab();
    fireEvent.click(await screen.findByRole("button", { name: "Download backup" }));
    await enterPassword("wrong");
    await waitFor(() => expect(state.toast.error).toHaveBeenCalledWith("That password is wrong. Try again."));
  });

  it("refuses up front when not even two parts fit", async () => {
    install({ fits: false });
    renderTab();
    expect(await screen.findByRole("alert")).toHaveTextContent(/hasn't room to prepare the backup/);
    expect(screen.getByRole("button", { name: "Download backup" })).toBeDisabled();
  });

  it("offers Move to another Easy before the download, now its panel is wired", async () => {
    renderTab();
    await screen.findByRole("button", { name: "Download backup" });
    const move = screen.getByRole("heading", { name: "Move to another Easy" });
    const download = screen.getByRole("heading", { name: "Or download backup" });
    // Move comes first, as the plan orders the two actions.
    expect(move.compareDocumentPosition(download) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe("the prepared download", () => {
  function renderPrepared() {
    return render(<PreparedDownload exportId="e1" aboutParts={9} onStartAnother={() => undefined} />);
  }

  it("shows progress while the parts are packed", async () => {
    current = status({ phase: "packing", status: "building", progress: { entitiesDone: 5, entitiesTotal: 20 }, parts: status().parts.slice(0, 2), manifestUrl: null });
    renderPrepared();
    expect(await screen.findByText(/Preparing your backup: part 2 of about 9/)).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "Backup progress" })).toHaveAttribute("aria-valuenow", "25");
  });

  it("offers a plain link per part and the manifest once ready", async () => {
    renderPrepared();
    expect(await screen.findByText(/Your backup is ready: 3 parts, 3\.00 GB\./)).toBeInTheDocument();
    const links = within(screen.getByRole("list", { name: "Backup parts" })).getAllByRole("link");
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/__files__/tok1/export-e1-part-001.zip",
      "/__files__/tok2/export-e1-part-002.zip",
      "/__files__/tok3/export-e1-part-003.zip",
      "/__files__/tokm/export-e1.master-manifest.json",
    ]);
    expect(links[0]).toHaveAttribute("download", "export-e1-part-001.zip");
  });

  it("Download all clicks each link in turn, never fetching a part into the page", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const createObjectURL = vi.fn();
    URL.createObjectURL = createObjectURL;
    const clicked: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this.getAttribute("href") ?? "");
    });
    renderPrepared();
    await screen.findByText(/Your backup is ready/);
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "Download all" }));
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(clicked).toEqual([
      "/__files__/tok1/export-e1-part-001.zip",
      "/__files__/tok2/export-e1-part-002.zip",
      "/__files__/tok3/export-e1-part-003.zip",
      "/__files__/tokm/export-e1.master-manifest.json",
    ]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(createObjectURL).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("in a rolling window, says why and follows each link as its part appears", async () => {
    const clicked: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this.getAttribute("href") ?? "");
    });
    const parts = status().parts;
    current = status({ mode: "rollingWindow", phase: "waitingForDownload", status: "building", parts: [parts[0]], manifestUrl: null });
    renderPrepared();
    expect(await screen.findByText(/prepares two parts at a time/)).toBeInTheDocument();
    expect(screen.getByText(/If a part fails to save, start the backup again\./)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Download all" }));
    await waitFor(() => expect(clicked).toEqual(["/__files__/tok1/export-e1-part-001.zip"]));
    // The next poll (every 2 s) finds part 1 downloaded and gone, part 2 ready.
    current = status({
      mode: "rollingWindow",
      phase: "waitingForDownload",
      status: "building",
      parts: [{ ...parts[0], state: "deleted", downloadUrl: null }, parts[1]],
      manifestUrl: null,
    });
    await waitFor(
      () => expect(clicked).toEqual(["/__files__/tok1/export-e1-part-001.zip", "/__files__/tok2/export-e1-part-002.zip"]),
      { timeout: 4000 },
    );
    // A retired part's link goes.
    expect(screen.queryByRole("link", { name: "export-e1-part-001.zip" })).not.toBeInTheDocument();
  });

  it("lists what looked like a password or key, capped, as information and not an error", async () => {
    current = status({
      warnings: Array.from({ length: 100 }, (_, i) => ({ kind: "tokenShape" as const, archivePath: `workspaces/w1/files/notes-${i}.txt` })),
      warningCount: 103,
    });
    renderPrepared();
    expect(await screen.findByText(/103 files looked like they contain a password or key; they were included as they are\./)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show the files" }));
    const list = screen.getByRole("list", { name: "Files that looked like they contain a password or key" });
    expect(within(list).getByText("workspaces/w1/files/notes-0.txt")).toBeInTheDocument();
    expect(within(list).getByText("and 3 more")).toBeInTheDocument();
  });
});
