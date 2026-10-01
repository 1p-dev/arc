/** @vitest-environment jsdom */

/**
 * The Backup tab: the estimate and the last backup, Include secrets and
 * Protect with a passphrase, the password re-check, one prepared backup of the
 * whole instance, and its download view in both modes, with what the backup
 * left out or flagged, read a page at a time. Download all clicks
 * each prepared link through the browser's download manager: no part is ever
 * fetched into the page, and no zip of zips is built.
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExportNote, ExportStatusResponse, Page } from "@/gateway/backupApi";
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

import { measuringWords } from "@/gateway/backupWords";
import BackupTab, { PreparedDownload } from "@/pages/backups/BackupTab";
import { FULL_BACKUP_SELECTION } from "@/pages/backups/full-backup";

/** Sizes on the Backup tab are decimal: 1 GB is 1,000,000,000 bytes. */
const GB = 1e9;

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
    skippedCount: 0,
    warnings: [],
    warningCount: 0,
    error: null,
    ...overrides,
  };
}

let starts: Array<Record<string, unknown>>;
let current: ExportStatusResponse;
let notes: ExportNote[];
let notesError: Error | null;

/** `backup.export.notes` as the runtime pages it: a cursor, a limit, the whole count. */
function notesPage(params: Record<string, unknown>): Page<ExportNote> {
  if (notesError) throw notesError;
  const limit = Number(params.limit ?? 100);
  const start = params.cursor ? Number(params.cursor) : 0;
  const items = notes.slice(start, start + limit);
  const next = start + items.length;
  return { items, nextCursor: next < notes.length ? String(next) : null, total: notes.length };
}

function install(options: { fits?: boolean; latest?: boolean; start?: () => unknown; estimate?: () => unknown } = {}) {
  starts = [];
  current = status();
  notes = [];
  notesError = null;
  state.gateway = fakeGateway({
    "backup.export.estimate": () => options.estimate?.() ?? ({
      state: "ready",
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
    "backup.export.notes": notesPage,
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
    await waitFor(() => expect(screen.getByText(/Download size: about 4\.20 GB in 9 parts\./)).toBeInTheDocument());
    expect(screen.getByText(/Last backup:/)).toBeInTheDocument();
    expect(state.gateway.request).toHaveBeenCalledWith("backup.export.estimate", {
      scope: { kind: "instance" },
      selection: FULL_BACKUP_SELECTION,
      flags: { includeDependencies: true, includeWorkspaceFiles: true, includeSecrets: false, includeAgentSkills: true, skipOnError: true },
    });
  });

  it("shows how far the measuring has got, then the size, asking again rather than waiting on one request", async () => {
    let asked = 0;
    install({
      estimate: () => {
        asked += 1;
        return asked === 1
          ? { state: "measuring", progress: { entitiesDone: 3, entitiesTotal: 9, files: 1200, bytes: 5e8 } }
          : undefined;
      },
    });
    renderTab();
    expect(await screen.findByText(/Measuring… 3 of 9 items, 1,200 files so far\./)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText(/Download size: about 4\.20 GB in 9 parts\./)).toBeInTheDocument(), { timeout: 5000 });
    expect(asked).toBe(2);
    expect(screen.queryByText(/timed out/)).not.toBeInTheDocument();
    expect(measuringWords({ entitiesDone: 0, entitiesTotal: 0, files: 0, bytes: 0 })).toBe("Measuring… listing what to back up.");
  });

  it("offers Measure again after a measuring failed, and asks the runtime to try once more only then", async () => {
    const asked: Array<Record<string, unknown>> = [];
    install({
      estimate: () => {
        asked.push({});
        if (asked.length === 1) throw rpcError("estimate_failed", "backup: measuring this backup took longer than 600 seconds, so it was stopped. Ask again to measure it once more.");
        return undefined;
      },
    });
    renderTab();
    expect(await screen.findByText(/took longer than 600 seconds/)).toBeInTheDocument();
    // Nothing asks again on its own.
    expect(asked).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Measure again" }));
    await waitFor(() => expect(screen.getByText(/Download size: about 4\.20 GB in 9 parts\./)).toBeInTheDocument());
    const estimates = state.gateway.request.mock.calls.filter(([method]) => method === "backup.export.estimate");
    expect(estimates[0][1]).not.toHaveProperty("retry");
    expect(estimates[1][1]).toMatchObject({ retry: true });
    expect(screen.queryByRole("button", { name: "Measure again" })).not.toBeInTheDocument();
  });

  it("names the network drives the estimate did not measure", async () => {
    install({
      estimate: () => ({
        state: "ready",
        counts: { chat: 5 },
        bytes: 5 * GB,
        archiveBytes: 4.2 * GB,
        partCount: 9,
        freeBytes: 20 * GB,
        mode: "rollingWindow",
        fits: true,
        notMeasured: ["/mnt/nas"],
      }),
    });
    renderTab();
    expect(await screen.findByText(/Not measured: a folder on a network drive \(\/mnt\/nas\)\. The backup will be larger by what it holds/)).toBeInTheDocument();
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
    expect(await screen.findByText(/Your backup is ready: 3 parts, 3\.00 GB to download\./)).toBeInTheDocument();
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
});

describe("what a backup left out or flagged", () => {
  const sentinel = { callback: null as IntersectionObserverCallback | null };
  const originalHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");

  beforeAll(() => {
    // The list's scroll box has a height, as max-h-64 gives it in a browser.
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 256 });
  });

  afterAll(() => {
    if (originalHeight) Object.defineProperty(HTMLElement.prototype, "offsetHeight", originalHeight);
  });

  beforeEach(() => {
    sentinel.callback = null;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        private readonly callback: IntersectionObserverCallback;
        constructor(callback: IntersectionObserverCallback) {
          this.callback = callback;
        }
        observe() {
          sentinel.callback = this.callback;
        }
        unobserve() {}
        disconnect() {
          if (sentinel.callback === this.callback) sentinel.callback = null;
        }
      },
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function renderPrepared() {
    return render(<PreparedDownload exportId="e1" onStartAnother={() => undefined} />);
  }

  function notesCalls() {
    return state.gateway.request.mock.calls.filter(([method]) => method === "backup.export.notes");
  }

  const SKIPPED = Array.from({ length: 187 }, (_, i) => ({
    kind: "skipped" as const,
    type: i % 2 === 0 ? "chat" : "memorySystem",
    id: `item-${String(i).padStart(3, "0")}`,
    reason: `nothing to pack in item ${i}`,
  }));

  it("counts every item left out and lists them a page at a time, each with its reason", async () => {
    notes = [...SKIPPED, { kind: "tokenShape", archivePath: "workspaces/w1/files/notes.txt", group: "workspaces/w1" }];
    current = status({ skipped: SKIPPED.slice(0, 100).map(({ type, id, reason }) => ({ type, id, reason })), skippedCount: 187, warningCount: 1 });
    renderPrepared();
    expect(await screen.findByText(/187 items were left out of this backup\./)).toBeInTheDocument();
    expect(screen.getByText(/1 file looked like it contains a password or key; the list says what was done with it\./)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    // Nothing is read until the operator asks.
    expect(notesCalls()).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Show what and why" }));
    const list = await screen.findByRole("list", { name: "What this backup left out or flagged" });
    expect(notesCalls()).toHaveLength(1);
    expect(notesCalls()[0][1]).toEqual({ exportId: "e1", cursor: undefined, limit: 100 });
    const rows = within(list).getAllByRole("listitem");
    expect(rows[0]).toHaveAttribute("aria-setsize", "188");
    expect(rows[0]).toHaveTextContent("Chat");
    expect(rows[0]).toHaveTextContent("item-000");
    expect(rows[0]).toHaveTextContent("nothing to pack in item 0");
    expect(rows[1]).toHaveTextContent("Memory Space");
    expect(rows[1]).toHaveTextContent("nothing to pack in item 1");

    // The end of the list comes into view: the next page, from the cursor the first returned.
    await act(async () => {
      sentinel.callback?.([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
      await Promise.resolve();
    });
    await waitFor(() => expect(notesCalls()).toHaveLength(2));
    expect(notesCalls()[1][1]).toEqual({ exportId: "e1", cursor: "100", limit: 100 });
    await waitFor(() => expect(sentinel.callback).toBeNull());
  });

  it("shows a flagged file's path and why it was flagged", async () => {
    notes = [{ kind: "tokenShape", archivePath: "workspaces/w1/files/keys.txt", group: "workspaces/w1" }];
    current = status({ warnings: [{ kind: "tokenShape", archivePath: "workspaces/w1/files/keys.txt", group: "workspaces/w1" }], warningCount: 1 });
    renderPrepared();
    expect(await screen.findByText(/1 file looked like it contains a password or key; the list says what was done with it\./)).toBeInTheDocument();
    expect(screen.queryByText(/left out of this backup/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show the file" }));
    const list = await screen.findByRole("list", { name: "What this backup left out or flagged" });
    const [row] = within(list).getAllByRole("listitem");
    expect(row).toHaveTextContent("workspaces/w1/files/keys.txt");
    expect(row).toHaveTextContent("Looked like a password or key; included as it is.");
  });

  it("ends a list that holds fewer than the counts with the runtime's row saying how many more", async () => {
    const flagged = Array.from({ length: 3 }, (_, i) => ({ kind: "tokenShape" as const, archivePath: `workspaces/w1/files/notes-${i}.txt`, group: "workspaces/w1" }));
    notes = [...flagged, { kind: "skipped", type: "more", id: "and 4 more", reason: "Counted but not listed." }];
    current = status({ warnings: flagged, warningCount: 7 });
    renderPrepared();
    expect(await screen.findByText(/7 files looked like they contain a password or key; the list says what was done with each\./)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show the files" }));
    const list = await screen.findByRole("list", { name: "What this backup left out or flagged" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(4);
    const last = rows.at(-1)!;
    expect(last).toHaveTextContent("Notes");
    expect(last).toHaveTextContent("and 4 more");
    expect(last).toHaveTextContent("Counted but not listed.");
    // It closes the list: no store heading above it, and no second count of its own.
    expect(last).not.toHaveTextContent("Left out");
    expect(screen.queryByText(/counted but not listed$/)).not.toBeInTheDocument();
  });

  it("shows a caller who may not read them how many files each store left out for their names", async () => {
    notes = [
      { kind: "skipped", type: "secretFiles", id: "workspaces/w1", reason: "3 files left out for a credential store's name; an administrator can see which." },
      { kind: "tokenShape", archivePath: "workspaces/w1/files/notes.txt", group: "workspaces/w1" },
    ];
    current = status({ skippedCount: 3, warningCount: 1 });
    renderPrepared();
    fireEvent.click(await screen.findByRole("button", { name: "Show what and why" }));
    const list = await screen.findByRole("list", { name: "What this backup left out or flagged" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("Left out");
    expect(rows[0]).toHaveTextContent("Files");
    expect(rows[0]).toHaveTextContent("workspaces/w1");
    expect(rows[0]).toHaveTextContent("3 files left out for a credential store's name; an administrator can see which.");
    // The three files are one row, not three unlisted: nothing counts them again.
    expect(screen.queryByText(/more files?, counted but not listed/)).not.toBeInTheDocument();
  });

  it("lists every warning grouped by its store, says which were masked, and names a file left out for its name", async () => {
    notes = [
      { kind: "skipped", type: "file", id: "agents/main/workspace/agents/voice/auth-profiles.json", reason: "Its name is a credential store's: it travels only in a backup with secrets." },
      { kind: "tokenShape", archivePath: "agents/main/workspace/notes.md", group: "agents/main" },
      { kind: "tokenShape", archivePath: "instance/files/state/canvas/site/app.js", group: "path:state:canvas" },
      { kind: "tokenShape", archivePath: "instance/files/state/canvas/site/vendor.js", group: "path:state:canvas" },
      { kind: "masked", archivePath: "instance/rows/easy.db/engram_runs.jsonl", group: "table:easy.db:engram_runs" },
    ];
    current = status({ skippedCount: 1, warningCount: 4 });
    renderPrepared();
    fireEvent.click(await screen.findByRole("button", { name: "Show what and why" }));
    const list = await screen.findByRole("list", { name: "What this backup left out or flagged" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("Left out");
    expect(rows[0]).toHaveTextContent("File");
    expect(rows[0]).toHaveTextContent("agents/main/workspace/agents/voice/auth-profiles.json");
    expect(rows[1]).toHaveTextContent("agents/main");
    // A group's name heads its first row only.
    expect(rows[2]).toHaveTextContent("path:state:canvas");
    expect(rows[3]).not.toHaveTextContent("path:state:canvas");
    expect(rows[3]).toHaveTextContent("instance/files/state/canvas/site/vendor.js");
    expect(rows[4]).toHaveTextContent("table:easy.db:engram_runs");
    expect(rows[4]).toHaveTextContent("Values that looked like a password or key were masked.");
  });

  it("shows a list that cannot be read as an alert", async () => {
    notesError = rpcError("not_found", "export not found");
    current = status({ skippedCount: 2 });
    renderPrepared();
    fireEvent.click(await screen.findByRole("button", { name: "Show what and why" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("export not found");
  });

  it("shows nothing when the backup left nothing out and flagged nothing", async () => {
    renderPrepared();
    expect(await screen.findByText(/Your backup is ready/)).toBeInTheDocument();
    // The same queries find the summary and its trigger in the tests above.
    expect(screen.queryByText(/left out of this backup|password or key/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Show what and why|Show the files?/ })).not.toBeInTheDocument();
    expect(notesCalls()).toHaveLength(0);
  });
});
