/** @vitest-environment jsdom */

/**
 * The Backup tab: Back up now with two choices, Download a backup or Move to
 * another Player One, each opening only its own area, Change going back, and Past
 * backups folded below. In each area: Include secrets and Protect with a
 * passphrase, the estimate, the password re-check, one prepared backup of the
 * whole instance, and its download view in both modes, with what the backup
 * left out or flagged, read a page at a time. Download all clicks
 * each prepared link through the browser's download manager: no part is ever
 * fetched into the page, and no zip of zips is built.
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExportListItem, ExportNote, ExportStatusResponse, MoveStatusResponse, Page } from "@/gateway/backupApi";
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
// The re-check dialog asks how this installation signs in (ReauthCheck.tsx): with a password, here.
vi.mock("@/gateway/playerOneAuthApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/playerOneAuthApi")>()),
  createPlayerOneAuthApi: () => ({
    gatewayStatus: async () => ({ gatewayReachable: true, signIn: { methods: ["password"] } }),
  }),
}));

import { REAUTH_REFUSAL_WORDS, measuringWords } from "@/gateway/backupWords";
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
let listCalls: Array<Record<string, unknown>>;
let statusError: Error | null;
let move: MoveStatusResponse | null;

/** `backup.export.notes` as the runtime pages it: a cursor, a limit, the whole count. */
function notesPage(params: Record<string, unknown>): Page<ExportNote> {
  if (notesError) throw notesError;
  const limit = Number(params.limit ?? 100);
  const start = params.cursor ? Number(params.cursor) : 0;
  const items = notes.slice(start, start + limit);
  const next = start + items.length;
  return { items, nextCursor: next < notes.length ? String(next) : null, total: notes.length };
}

const CODE = `player-one-move-1.${"A".repeat(120)}`;

/** An expiry the links have not reached yet. */
const FUTURE = new Date(Date.now() + 20 * 60 * 60 * 1000).toISOString();

function pastTrigger() {
  return within(screen.getByRole("heading", { name: "Past backups" })).getByRole("button", { name: "Past backups" });
}

function fullBackup(overrides: Partial<ExportListItem> = {}): ExportListItem {
  return {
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
    ...overrides,
  };
}

function moveStatus(overrides: Partial<MoveStatusResponse> = {}): MoveStatusResponse {
  return {
    exportId: "e1",
    state: "waiting",
    expiresAt: "2026-10-01T18:00:00.000Z",
    claimedBy: null,
    partsConfirmed: 0,
    partsTotal: 3,
    refusal: null,
    parts: [],
    refusalDetail: null,
    ...overrides,
  };
}

function install(
  options: {
    fits?: boolean;
    latest?: boolean | ExportListItem;
    start?: () => unknown;
    estimate?: () => unknown;
    moveAvailable?: boolean;
    move?: MoveStatusResponse | null;
  } = {},
) {
  starts = [];
  current = status();
  notes = [];
  notesError = null;
  listCalls = [];
  statusError = null;
  move = options.move ?? null;
  const latest = options.latest === true ? fullBackup() : options.latest || null;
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
    "backup.export.estimate.release": () => ({ released: true }),
    "backup.export.list": (params) => {
      // The tab asks only for backups of everything: the latest one, or Past backups a page at a time.
      expect(params).toMatchObject({ kind: "full" });
      expect(params).not.toHaveProperty("section");
      listCalls.push(params);
      return latest ? { items: [latest], nextCursor: null, total: 1 } : { items: [], nextCursor: null, total: 0 };
    },
    "backup.export.start": (params) => {
      starts.push(params);
      if (options.start) return options.start();
      return { exportId: "e1", mode: "wholeSet" };
    },
    "backup.export.status": () => {
      if (statusError) throw statusError;
      return current;
    },
    "backup.export.notes": notesPage,
    "backup.move.availability": () => ({
      available: options.moveAvailable ?? true,
      refusal: options.moveAvailable === false ? "no_public_address" : null,
      maxPartBytes: GB,
    }),
    "backup.move.issue": () => {
      move = moveStatus();
      return { exportId: "e1", code: CODE, expiresAt: "2026-10-01T18:00:00.000Z" };
    },
    "backup.move.status": () => {
      if (!move) throw rpcError("not_found", "There is no move code for that backup.");
      return move;
    },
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

async function enterPassword(value = "hunter2", confirm = "Prepare backup") {
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(await within(dialog).findByLabelText("Your password"), { target: { value } });
  fireEvent.click(within(dialog).getByRole("button", { name: confirm }));
}

function choice(name: "Download a backup" | "Move to another Player One") {
  return screen.getByRole("button", { name: new RegExp(`^${name}`) });
}

/** Back up now, then Download a backup. */
async function openDownload() {
  fireEvent.click(await screen.findByRole("button", { name: /^Download a backup/ }));
  return screen.findByRole("button", { name: "Download backup" });
}

/** Back up now, then Move to another Player One. */
async function openMove() {
  fireEvent.click(await screen.findByRole("button", { name: /^Move to another Player One/ }));
  return screen.findByRole("button", { name: /Get a move code/ });
}

describe("Back up now", () => {
  it("opens on two choices, download first, and nothing from either way yet", async () => {
    renderTab();
    expect(screen.getByRole("heading", { name: "Back up now" })).toBeInTheDocument();
    const download = choice("Download a backup");
    const moveCard = choice("Move to another Player One");
    expect(download).toHaveTextContent("Save the whole instance as files on this computer.");
    expect(moveCard).toHaveTextContent("Copy everything straight to another Player One, using a move code.");
    expect(download.compareDocumentPosition(moveCard) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await waitFor(() => expect(moveCard).toBeEnabled());
    // Neither way's controls show until one is chosen.
    expect(screen.queryByRole("checkbox", { name: /Include secrets/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Download backup" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Get a move code/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/Download size|Size to send/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Change/ })).not.toBeInTheDocument();
  });

  it("stacks the two choices on a phone and sets them side by side from the small breakpoint", () => {
    renderTab();
    const grid = screen.getByTestId("backup-choices");
    expect(grid).toHaveClass("grid", "sm:grid-cols-2");
    expect(grid.className.split(/\s+/)).not.toContain("grid-cols-2");
    expect(within(grid).getAllByRole("button")).toHaveLength(2);
  });

  it("choosing Download shows only the download controls, with the size, and moves focus to it", async () => {
    renderTab();
    await openDownload();
    expect(screen.getByRole("heading", { name: "Download a backup" })).toHaveFocus();
    expect(screen.queryByRole("heading", { name: "Back up now" })).not.toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: /Include secrets/ })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText(/Download size: about 4\.20 GB in 9 parts\./)).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: /Get a move code/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/Pull from another Player One/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Move to another Player One/ })).not.toBeInTheDocument();
  });

  it("choosing Move shows only the move controls: how to use the code, the options, the size and Get a move code", async () => {
    renderTab();
    const get = await openMove();
    expect(screen.getByRole("heading", { name: "Move to another Player One" })).toHaveFocus();
    expect(screen.getByText(/open Backups, then Restore, and paste the code under Pull from another Player One/)).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: /Include secrets/ })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText(/Size to send: about 4\.20 GB in 9 parts\./)).toBeInTheDocument());
    await waitFor(() => expect(get).toBeEnabled());
    expect(screen.queryByRole("button", { name: "Download backup" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Download size/)).not.toBeInTheDocument();
  });

  it("Change goes back to the choice, focused on the way just left", async () => {
    renderTab();
    await openDownload();
    fireEvent.click(screen.getByRole("button", { name: /Change/ }));
    expect(screen.getByRole("heading", { name: "Back up now" })).toBeInTheDocument();
    expect(choice("Download a backup")).toHaveFocus();
    expect(screen.queryByRole("button", { name: "Download backup" })).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: /Include secrets/ })).not.toBeInTheDocument();

    await openMove();
    fireEvent.click(screen.getByRole("button", { name: /Change/ }));
    expect(choice("Move to another Player One")).toHaveFocus();
    expect(screen.queryByRole("button", { name: /Get a move code/ })).not.toBeInTheDocument();
  });

  it("keeps a move's code, shown only once, through Change and the other way", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    renderTab();
    const get = await openMove();
    await waitFor(() => expect(get).toBeEnabled());
    fireEvent.click(get);
    await enterPassword("hunter2", "Get code");
    const field = await screen.findByRole("textbox", { name: /Your move code/ });
    expect(field).toHaveValue(CODE);
    expect(screen.getByText(/Use it by/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^Copy$/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(CODE));

    fireEvent.click(screen.getByRole("button", { name: /Change/ }));
    await openDownload();
    // Nothing of the move shows on the download side.
    expect(screen.queryByRole("textbox", { name: /Your move code/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Revoke code/ })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Change/ }));
    fireEvent.click(choice("Move to another Player One"));
    expect(await screen.findByRole("textbox", { name: /Your move code/ })).toHaveValue(CODE);
    expect(screen.queryByRole("button", { name: "Download backup" })).not.toBeInTheDocument();
  });

  it("shows Move off, with the reason and the download instead, when this instance has no public address", async () => {
    install({ moveAvailable: false });
    renderTab();
    await waitFor(() => expect(choice("Move to another Player One")).toBeDisabled());
    expect(choice("Move to another Player One")).toHaveTextContent(/has no public address.*Download a backup instead/);
    expect(choice("Download a backup")).toBeEnabled();
  });

  it("reopens on Download when a download is still being prepared", async () => {
    install({ latest: fullBackup({ exportId: "e1", status: "building" }) });
    current = status({ phase: "packing", status: "building", progress: { entitiesDone: 5, entitiesTotal: 20 }, parts: status().parts.slice(0, 2), manifestUrl: null });
    renderTab();
    expect(await screen.findByText(/Preparing your backup: part 3 of about 9/)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Download a backup" })).toBeInTheDocument();
    // A resumed area does not take focus from wherever the operator is.
    expect(screen.getByRole("heading", { name: "Download a backup" })).not.toHaveFocus();
    // Its options no longer change anything, so they are not shown.
    expect(screen.queryByRole("checkbox", { name: /Include secrets/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Get a move code/ })).not.toBeInTheDocument();
  });

  it("reopens a backup claimed a moment ago on the same status: Preparing your backup, with the sizing's progress", async () => {
    install({ latest: fullBackup({ exportId: "e1", status: "building" }) });
    current = status({
      phase: "preparing",
      status: "building",
      progress: { entitiesDone: 0, entitiesTotal: 0 },
      parts: [],
      manifestUrl: null,
      measuring: { entitiesDone: 3, entitiesTotal: 9, files: 1200, bytes: 5e8 },
    });
    renderTab();
    const line = await screen.findByRole("status");
    expect(line).toHaveTextContent("Preparing your backup…");
    expect(line).toHaveTextContent("Measuring… 3 of 9 items, 1,200 files so far.");
    expect(screen.getByRole("heading", { name: "Download a backup" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Download backup|Starting/ })).not.toBeInTheDocument();
  });

  it("reopens on Move when a move is still going, without the download's links", async () => {
    install({ latest: fullBackup({ exportId: "e1", status: "ready", expiresAt: FUTURE }), move: moveStatus() });
    renderTab();
    expect(await screen.findByText(/^Waiting for the new instance\./)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Move to another Player One" })).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Backup parts" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Download all" })).not.toBeInTheDocument();
    // The move's backup stays folded away under Past backups.
    expect(pastTrigger()).toHaveAttribute("aria-expanded", "false");
  });

  it("opens on the choice with Past backups open when the last backup is ready and its links still work", async () => {
    install({ latest: fullBackup({ exportId: "e1", status: "ready", expiresAt: FUTURE }) });
    current = status({ bundleUrl: "/__files__/tokb/export-e1.tar", bundleBytes: 3 * GB });
    renderTab();
    const list = await screen.findByRole("list", { name: "Past backups" });
    expect(pastTrigger()).toHaveAttribute("aria-expanded", "true");
    expect(within(list).getByText("Ready")).toBeInTheDocument();
    expect(await within(list).findByRole("link", { name: /Download as one file/ })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Back up now" })).toBeInTheDocument();
    // Its links are in Past backups, not opened on the download side.
    expect(screen.queryByRole("list", { name: "Backup parts" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Download a backup" })).not.toBeInTheDocument();
  });

  it("keeps Past backups closed when the last backup is ready but its links have gone", async () => {
    install({ latest: fullBackup({ exportId: "e1", status: "ready", expiresAt: "2026-01-01T00:00:00.000Z" }) });
    renderTab();
    await screen.findByText(/Last backup:/);
    // The move check has answered (not a move) before the tab decides.
    await waitFor(() => expect(state.gateway.request).toHaveBeenCalledWith("backup.move.status", { exportId: "e1" }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(pastTrigger()).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("list", { name: "Past backups" })).not.toBeInTheDocument();
  });
});

describe("Past backups", () => {
  it("sit below the start, folded, with the last backup's date", async () => {
    install({ latest: true });
    renderTab();
    const past = screen.getByRole("heading", { name: "Past backups" });
    const start = screen.getByRole("heading", { name: "Back up now" });
    expect(start.compareDocumentPosition(past) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(await screen.findByText(/Last backup:/)).toBeInTheDocument();
    expect(within(past).getByRole("button", { name: "Past backups" })).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("list", { name: "Past backups" })).not.toBeInTheDocument();
    // Folded, only the latest is read, for its date.
    expect(listCalls).toEqual([{ kind: "full", limit: 1 }]);
  });

  it("says when there is none yet", async () => {
    renderTab();
    expect(await screen.findByText("No backup yet.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Past backups" }));
    expect(await screen.findByText(/No backups yet\. Back up now prepares one/)).toBeInTheDocument();
  });

  it("lists past backups while the size is still being measured", async () => {
    // The estimate never answers: Past backups is read on its own.
    install({ latest: true, estimate: () => new Promise(() => undefined) });
    renderTab();
    await screen.findByText(/Last backup:/);
    fireEvent.click(screen.getByRole("button", { name: "Past backups" }));
    const list = await screen.findByRole("list", { name: "Past backups" });
    expect(within(list).getByText("Full backup")).toBeInTheDocument();
    expect(state.gateway.request).toHaveBeenCalledWith("backup.export.estimate", expect.anything());
  });

  it("opens to list backups of everything a page at a time, without Run again", async () => {
    install({ latest: true });
    renderTab();
    await screen.findByText(/Last backup:/);
    fireEvent.click(screen.getByRole("button", { name: "Past backups" }));
    const list = await screen.findByRole("list", { name: "Past backups" });
    expect(within(list).getByText("Full backup")).toBeInTheDocument();
    expect(within(list).getByText("Expired")).toBeInTheDocument();
    expect(listCalls.at(-1)).toEqual({ kind: "full", cursor: undefined, limit: 20 });
    fireEvent.click(screen.getByRole("button", { name: "Refresh past backups" }));
    await waitFor(() => expect(listCalls.filter((call) => call.limit === 20).length).toBe(2));
    // A backup of everything starts again from Back up now, never by Run again.
    const trigger = within(await screen.findByRole("list", { name: "Past backups" })).getByRole("button", { name: "Export actions" });
    await act(async () => {
      fireEvent.keyDown(trigger, { key: "Enter" });
      await Promise.resolve();
    });
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: /Delete/ })).toBeInTheDocument();
    expect(within(menu).queryByRole("menuitem", { name: /Run again/ })).not.toBeInTheDocument();
  });
});

describe("a past backup's ways to download", () => {
  async function openReadyPast(partBytes: number | null = GB) {
    install({ latest: fullBackup({ exportId: "e1", status: "ready", expiresAt: FUTURE }) });
    current = status({
      parts: status().parts.map((part) => ({ ...part, bytes: partBytes })),
      expiresAt: FUTURE,
      bundleUrl: "/__files__/tokb/export-e1.tar",
      bundleBytes: 3 * GB,
      infoUrl: "/__files__/toki/export-e1-info.txt",
    });
    renderTab();
    return await screen.findByRole("list", { name: "Past backups" });
  }

  async function openMenu(list: HTMLElement) {
    const trigger = within(list).getByRole("button", { name: "Export actions" });
    await act(async () => {
      fireEvent.keyDown(trigger, { key: "Enter" });
      await Promise.resolve();
    });
    return await screen.findByRole("menu");
  }

  it("offers Download as one file on the row, and its menu holds only what the row does not", async () => {
    const clicks = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    const list = await openReadyPast();
    const one = await within(list).findByRole("link", { name: "Download as one file" });
    expect(one).toHaveAttribute("href", "/__files__/tokb/export-e1.tar");
    expect(one).toHaveAttribute("download", "export-e1.tar");
    expect(within(list).queryByRole("button", { name: /^Download all$|Download all parts|Download each part/ })).not.toBeInTheDocument();
    // The row's line under the title: what exists, nothing made up.
    expect(within(list).getByText("3 parts · 4.00 GB · links expire in 19 h")).toBeInTheDocument();
    const menu = await openMenu(list);
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Show parts", "Delete"]);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Show parts" }));
    expect(await within(list).findByRole("list", { name: "Parts" })).toBeInTheDocument();
    expect(clicks).not.toHaveBeenCalled();
  });

  it("with folders, puts Download all to a folder in the menu, beside the row's one file, never the one file twice", async () => {
    vi.stubGlobal("showDirectoryPicker", vi.fn());
    const list = await openReadyPast();
    await within(list).findByRole("link", { name: "Download as one file" });
    const menu = await openMenu(list);
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Download all to a folder",
      "Show parts",
      "Delete",
    ]);
    vi.unstubAllGlobals();
  });

  it("says what a backup left out on one quiet line under the row, not in a box", async () => {
    install({ latest: fullBackup({ exportId: "e1", status: "ready", expiresAt: FUTURE }) });
    current = status({ bundleUrl: "/__files__/tokb/export-e1.tar", bundleBytes: 3 * GB, skippedCount: 184, warningCount: 12 });
    renderTab();
    const list = await screen.findByRole("list", { name: "Past backups" });
    const line = await within(list).findByText(/184 items left out · 12 files flagged ·/);
    expect(within(line).getByRole("button", { name: "Show what and why" })).toBeInTheDocument();
    expect(list.querySelector(".notice, .notice-surface")).toBeNull();
    fireEvent.click(within(line).getByRole("button", { name: "Show what and why" }));
    await waitFor(() => expect(state.gateway.request).toHaveBeenCalledWith("backup.export.notes", { exportId: "e1", cursor: undefined, limit: 100 }));
  });

  it("gives a failed backup a short plain reason, its full message behind Details, and no empty counts", async () => {
    const raw =
      "backup: instance/files/state/canvas/assets/index-abc.js (in path:state:canvas) holds text shaped like a credential, and this backup does not include secrets.";
    install({
      latest: fullBackup({ exportId: "f1", status: "failed", partCount: null, totalBytes: null, error: raw, errorCode: "credentialShaped" }),
    });
    renderTab();
    fireEvent.click(screen.getByRole("button", { name: "Past backups" }));
    const list = await screen.findByRole("list", { name: "Past backups" });
    expect(within(list).getByText("Failed")).toBeInTheDocument();
    expect(within(list).getByText(/A file looked like it held a password or key\. Back up with secrets, or remove the file\./)).toBeInTheDocument();
    // No placeholders for what a failed backup does not have.
    expect(list.textContent).not.toMatch(/\? parts|links for|—/);
    expect(list.querySelector("[data-row-meta]")).toBeNull();
    // The raw message waits behind Details.
    expect(within(list).queryByText(raw)).not.toBeInTheDocument();
    fireEvent.click(within(list).getByRole("button", { name: "Details" }));
    expect(within(list).getByText(raw)).toBeInTheDocument();
    // Nothing to download or show: the menu is Delete alone.
    const menu = await openMenu(list);
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Delete"]);
  });

  it("saves a past backup into a folder where the browser can, with no click per file", async () => {
    const clicks = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    const opened: string[] = [];
    vi.stubGlobal(
      "showDirectoryPicker",
      vi.fn(async () => ({
        name: "Backups",
        getFileHandle: async (name: string) => ({
          getFile: async () => ({ size: 0 }),
          createWritable: async () => {
            opened.push(name);
            return { seek: async () => undefined, write: async () => undefined, close: async () => undefined, abort: async () => undefined };
          },
        }),
      })),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        status: 200,
        headers: { get: () => null },
        body: { getReader: () => ({ read: async () => ({ done: true }) }) },
      })),
    );
    const list = await openReadyPast(null);
    await within(list).findByRole("link", { name: "Download as one file" });
    const menu = await openMenu(list);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Download all to a folder" }));
    await waitFor(() =>
      expect(opened).toEqual([
        "export-e1-part-001.zip",
        "export-e1-part-002.zip",
        "export-e1-part-003.zip",
        "export-e1.master-manifest.json",
        "export-e1-info.txt",
      ]),
    );
    expect(clicks).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("keeps no helper that clicks a burst of links", async () => {
    const downloads = await import("@/pages/backups/downloads");
    expect(Object.keys(downloads)).toEqual(["clickDownload"]);
  });
});

describe("the download area", () => {
  it("states the size of everything after the options, and the start below them", async () => {
    renderTab();
    const start = await openDownload();
    const size = await screen.findByText(/Download size: about 4\.20 GB in 9 parts\./);
    const includeTick = screen.getByRole("checkbox", { name: /Include secrets/ });
    expect(includeTick.compareDocumentPosition(size) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(size.compareDocumentPosition(start) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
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
    await openDownload();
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
    await openDownload();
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

  it("lets the measuring go when the tab closes, asking with the request it estimated", async () => {
    install({ estimate: () => ({ state: "measuring", progress: { entitiesDone: 0, entitiesTotal: 0, files: 0, bytes: 0 } }) });
    const view = renderTab();
    await waitFor(() => expect(state.gateway.request).toHaveBeenCalledWith("backup.export.estimate", expect.anything()));
    expect(state.gateway.request).not.toHaveBeenCalledWith("backup.export.estimate.release", expect.anything());
    view.unmount();
    expect(state.gateway.request).toHaveBeenCalledWith("backup.export.estimate.release", {
      scope: { kind: "instance" },
      selection: FULL_BACKUP_SELECTION,
      flags: { includeDependencies: true, includeWorkspaceFiles: true, includeSecrets: false, includeAgentSkills: true, skipOnError: true },
    });
  });

  it("lets the last measuring go when Include secrets changes which backup is measured", async () => {
    renderTab();
    await openDownload();
    await screen.findByText(/Download size: about 4\.20 GB in 9 parts\./);
    fireEvent.click(screen.getByRole("checkbox", { name: /Include secrets/ }));
    await waitFor(() =>
      expect(state.gateway.request).toHaveBeenCalledWith(
        "backup.export.estimate.release",
        expect.objectContaining({ flags: expect.objectContaining({ includeSecrets: false }) }),
      ),
    );
    await waitFor(() =>
      expect(state.gateway.request).toHaveBeenCalledWith(
        "backup.export.estimate",
        expect.objectContaining({ flags: expect.objectContaining({ includeSecrets: true }) }),
      ),
    );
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
    await openDownload();
    expect(await screen.findByText(/Not measured: a folder on a network drive \(\/mnt\/nas\)\. The backup will be larger by what it holds/)).toBeInTheDocument();
  });

  it("selects every type and the instance itself, never the legacy snapshot", () => {
    expect(FULL_BACKUP_SELECTION).toMatchObject({ chats: "all", agents: "all", skills: "all", systemNotes: "all", instance: "all" });
    expect(FULL_BACKUP_SELECTION).not.toHaveProperty("projects");
  });

  it("goes straight to Preparing your backup once the password is given, never a busy button", async () => {
    let reply: (value: unknown) => void = () => undefined;
    install({ start: () => new Promise((resolve) => { reply = resolve; }) });
    current = status({ phase: "preparing", status: "building", parts: [], manifestUrl: null, measuring: null });
    renderTab();
    fireEvent.click(await openDownload());
    await enterPassword();
    // Before the start has even replied: the status, no button.
    expect(await screen.findByRole("status")).toHaveTextContent("Preparing your backup…");
    expect(screen.queryByRole("button", { name: /Download backup|Starting/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: /Include secrets/ })).not.toBeInTheDocument();
    await act(async () => {
      reply({ exportId: "e1", mode: null });
      await Promise.resolve();
    });
    // The server's own status takes over, saying the same.
    await waitFor(() => expect(state.gateway.request).toHaveBeenCalledWith("backup.export.status", { exportId: "e1" }));
    expect(screen.getByRole("status")).toHaveTextContent("Preparing your backup…");
    expect(screen.queryByRole("button", { name: /Download backup|Starting/ })).not.toBeInTheDocument();
  });

  it("prepares one backup of the instance after the password check, without a passphrase by default", async () => {
    renderTab();
    fireEvent.click(await openDownload());
    await enterPassword();
    await waitFor(() => expect(starts).toHaveLength(1));
    expect(starts[0]).toEqual({
      scope: { kind: "instance" },
      selection: FULL_BACKUP_SELECTION,
      flags: { includeDependencies: true, includeWorkspaceFiles: true, includeSecrets: false, includeAgentSkills: true, skipOnError: true },
      reauth: { password: "hunter2" },
    });
    // The prepared links take the start's place, and the options go.
    expect(await screen.findByText(/Your backup is ready: 3 parts/)).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: /Include secrets/ })).not.toBeInTheDocument();
  });

  it("asks for a passphrase with secrets, checks it, and warns that a lost one is a lost backup", async () => {
    renderTab();
    await openDownload();
    fireEvent.click(screen.getByRole("checkbox", { name: /Include secrets/ }));
    expect(screen.getByText(/If you lose this passphrase, the backup cannot be opened/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Download backup" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Passphrase"), { target: { value: "short" } });
    expect(screen.getByText("Strength: Too short")).toBeInTheDocument();
    expect(screen.getAllByText("Use at least 8 characters.").length).toBeGreaterThan(0);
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
    await openDownload();
    fireEvent.click(screen.getByRole("checkbox", { name: /Protect with a passphrase/ }));
    fireEvent.change(screen.getByLabelText("Passphrase"), { target: { value: "a long enough one" } });
    fireEvent.change(screen.getByLabelText("Type it again"), { target: { value: "a long enough one" } });
    fireEvent.click(screen.getByRole("button", { name: "Download backup" }));
    await enterPassword();
    await waitFor(() => expect(starts).toHaveLength(1));
    expect(starts[0]).toMatchObject({ flags: expect.objectContaining({ includeSecrets: false }), passphrase: "a long enough one" });
  });

  it("keeps the options chosen when the operator changes the way", async () => {
    renderTab();
    await openDownload();
    fireEvent.click(screen.getByRole("checkbox", { name: /Include secrets/ }));
    fireEvent.click(screen.getByRole("button", { name: /Change/ }));
    await openMove();
    expect(screen.getByRole("checkbox", { name: /Include secrets/ })).toBeChecked();
    expect(screen.getByText(/If you lose this passphrase, the backup cannot be opened/)).toBeInTheDocument();
  });

  it("words a refused password check", async () => {
    install({ start: () => { throw rpcError("reauth_failed"); } });
    renderTab();
    fireEvent.click(await openDownload());
    await enterPassword("wrong");
    await waitFor(() => expect(state.toast.error).toHaveBeenCalledWith(REAUTH_REFUSAL_WORDS.reauth_failed));
  });

  it("refuses up front when not even two parts fit", async () => {
    install({ fits: false });
    renderTab();
    await openDownload();
    expect(await screen.findByRole("alert")).toHaveTextContent(/hasn't room to prepare the backup/);
    expect(screen.getByRole("button", { name: "Download backup" })).toBeDisabled();
  });
});

describe("the move area", () => {
  it("keeps Get a move code off while not even two parts fit, pointing at the size above it", async () => {
    install({ fits: false });
    renderTab();
    const get = await openMove();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/hasn't room to prepare the backup/);
    await waitFor(() => expect(screen.getByText(/There isn't room to prepare the backup; see above\./)).toBeInTheDocument());
    expect(get).toBeDisabled();
    expect(alert.compareDocumentPosition(get) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe("the prepared download", () => {
  function renderPrepared() {
    return render(<PreparedDownload exportId="e1" aboutParts={9} onStartAnother={() => undefined} />);
  }

  it("says why a backup refused while it was being sized is gone, and offers to try again", async () => {
    const tryAgain = vi.fn();
    current = status({ phase: "preparing", status: "building", parts: [], manifestUrl: null });
    render(<PreparedDownload exportId="e1" aboutParts={9} onStartAnother={tryAgain} />);
    expect(await screen.findByRole("status")).toHaveTextContent("Preparing your backup…");
    statusError = rpcError("too_many_files", "This backup would hold about 600,000 files, more than the 500,000 a restore reads.");
    expect(await screen.findByRole("alert", {}, { timeout: 4000 })).toHaveTextContent(/more than the 500,000 a restore reads/);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(tryAgain).toHaveBeenCalled();
  });

  it("keeps saying Preparing through a passing error, and asks again", async () => {
    current = status({ phase: "preparing", status: "building", parts: [], manifestUrl: null });
    renderPrepared();
    expect(await screen.findByRole("status")).toHaveTextContent("Preparing your backup…");
    statusError = rpcError("unavailable", "the runtime is restarting");
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Preparing your backup…");
  });

  it("shows progress while the parts are packed", async () => {
    current = status({ phase: "packing", status: "building", progress: { entitiesDone: 5, entitiesTotal: 20 }, parts: status().parts.slice(0, 2), manifestUrl: null });
    renderPrepared();
    expect(await screen.findByText(/Preparing your backup: part 3 of about 9/)).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "Backup progress" })).toHaveAttribute("aria-valuenow", "25");
  });

  it("offers each written part's link while the rest are still being prepared, and the manifest only once done", async () => {
    current = status({ phase: "packing", status: "building", parts: status().parts.slice(0, 2), manifestUrl: null });
    renderPrepared();
    const list = await screen.findByRole("list", { name: "Backup parts" });
    expect(within(list).getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual([
      "/__files__/tok1/export-e1-part-001.zip",
      "/__files__/tok2/export-e1-part-002.zip",
    ]);
    expect(within(list).queryByText(/Manifest/)).not.toBeInTheDocument();
    expect(screen.getByText("Keep every part and the manifest together to restore.")).toBeInTheDocument();
    expect(screen.getByText("2 parts are ready to download.")).toBeInTheDocument();
  });

  it("spins only for the part being written; parts still to come wait without a spinner", async () => {
    current = status({ phase: "packing", status: "building", parts: status().parts.slice(0, 2), manifestUrl: null });
    const { container } = renderPrepared();
    const list = await screen.findByRole("list", { name: "Backup parts" });
    expect(list.querySelectorAll(".animate-spin")).toHaveLength(1);
    const writing = list.querySelector('[data-part-state="writing"]')!;
    expect(writing).toHaveTextContent("Part 3");
    expect(writing).toHaveTextContent("Being written");
    expect(writing.querySelector(".animate-spin")).not.toBeNull();
    const waiting = list.querySelector('[data-part-state="waiting"]')!;
    expect(waiting).toHaveTextContent("Parts 4 to about 9");
    expect(waiting).toHaveTextContent("Waiting");
    expect(waiting.querySelector(".animate-spin")).toBeNull();
    for (const row of list.querySelectorAll('[data-part-state="written"]')) {
      expect(row.querySelector(".animate-spin")).toBeNull();
    }
    expect(container.querySelectorAll(".animate-spin")).toHaveLength(1);
  });

  it("without folders, offers no burst of links while a whole set is prepared, then the one file once it is complete", async () => {
    const clicks = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    current = status({ phase: "packing", status: "building", parts: status().parts.slice(0, 2), manifestUrl: null });
    renderPrepared();
    expect(await screen.findByText("2 parts are ready to download.")).toBeInTheDocument();
    expect(screen.getByText(/Download as one file comes here once every part is written/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Download all|Download each part/ })).not.toBeInTheDocument();
    // Complete: the one file, as a plain link.
    current = status({ bundleUrl: "/__files__/tokb/export-e1.tar", bundleBytes: 3 * GB, infoUrl: "/__files__/toki/export-e1-info.txt" });
    expect(await screen.findByRole("link", { name: /Download as one file/ }, { timeout: 4000 })).toHaveAttribute(
      "href",
      "/__files__/tokb/export-e1.tar",
    );
    expect(clicks).not.toHaveBeenCalled();
  });

  /** A folder as the File System Access API hands one over, recording what is written into it. */
  function fakeFolder(already: Record<string, number> = {}) {
    const opened: Record<string, number> = {};
    const seeks: Record<string, number[]> = {};
    const written: Record<string, number> = {};
    const folder = {
      name: "Backups",
      getFileHandle: async (name: string) => ({
        getFile: async () => ({ size: already[name] ?? 0 }),
        createWritable: async () => {
          opened[name] = (opened[name] ?? 0) + 1;
          return {
            seek: async (position: number) => {
              (seeks[name] ??= []).push(position);
            },
            write: async (data: Uint8Array) => {
              written[name] = (written[name] ?? 0) + data.byteLength;
            },
            close: async () => undefined,
            abort: async () => undefined,
          };
        },
      }),
    };
    return { folder, opened, seeks, written };
  }

  /** A response whose body is `bytes` bytes, in one chunk; a 206 says where it starts. */
  function served(bytes: number, statusCode: number, from = 0) {
    let sent = false;
    return {
      status: statusCode,
      headers: { get: (name: string) => (name === "Content-Range" && statusCode === 206 ? `bytes ${from}-${from + bytes - 1}/${from + bytes}` : null) },
      body: {
        getReader: () => ({
          read: async () => {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: new Uint8Array(bytes) };
          },
        }),
      },
    };
  }

  it("Download all asks for a folder once, saves each part there as it is written and the manifest and note last, never a click per file", async () => {
    const anchorClicks = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    // Part 1 was partly saved by an earlier try.
    const { folder, opened, seeks, written } = fakeFolder({ "export-e1-part-001.zip": 4 });
    const picker = vi.fn(async () => folder);
    vi.stubGlobal("showDirectoryPicker", picker);
    const fetches: Array<[string, string | undefined]> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: { headers?: Record<string, string> }) => {
        const range = init?.headers?.Range;
        fetches.push([url, range]);
        const from = range ? Number(/bytes=(\d+)-/.exec(range)?.[1] ?? 0) : 0;
        return served((url.includes("tokm") || url.includes("toki") ? 5 : 10) - from, range ? 206 : 200, from);
      }),
    );
    const small = status().parts.map((part) => ({ ...part, bytes: 10 }));
    current = status({ phase: "packing", status: "building", parts: small.slice(0, 2), manifestUrl: null });
    renderPrepared();
    fireEvent.click(await screen.findByRole("button", { name: "Download all to a folder" }));
    await waitFor(() => expect(opened).toEqual({ "export-e1-part-001.zip": 1, "export-e1-part-002.zip": 1 }));
    expect(picker).toHaveBeenCalledTimes(1);
    // Part 1 resumes where it stopped; part 2 starts from the beginning.
    expect(fetches.slice(0, 2)).toEqual([
      ["/__files__/tok1/export-e1-part-001.zip", "bytes=4-"],
      ["/__files__/tok2/export-e1-part-002.zip", undefined],
    ]);
    expect(seeks).toEqual({ "export-e1-part-001.zip": [4] });
    expect(written).toEqual({ "export-e1-part-001.zip": 6, "export-e1-part-002.zip": 10 });
    expect(screen.getByRole("button", { name: "Saving each part to “Backups”" })).toBeInTheDocument();

    // The set completes: the last part, the manifest and the note, each saved once into the same folder.
    current = status({ parts: small, infoUrl: "/__files__/toki/export-e1-info.txt" });
    await waitFor(
      () =>
        expect(opened).toEqual({
          "export-e1-part-001.zip": 1,
          "export-e1-part-002.zip": 1,
          "export-e1-part-003.zip": 1,
          "export-e1.master-manifest.json": 1,
          "export-e1-info.txt": 1,
        }),
      { timeout: 6000 },
    );
    expect(picker).toHaveBeenCalledTimes(1);
    expect(anchorClicks).not.toHaveBeenCalled();
    const list = screen.getByRole("list", { name: "Backup parts" });
    await waitFor(() => expect(within(list).getAllByText("Saved")).toHaveLength(5));
    vi.unstubAllGlobals();
  });

  it("does nothing when the folder picker is closed", async () => {
    vi.stubGlobal("showDirectoryPicker", vi.fn(async () => {
      throw new DOMException("closed", "AbortError");
    }));
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    renderPrepared();
    fireEvent.click(await screen.findByRole("button", { name: "Download all to a folder" }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Download all to a folder" })).toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  it("offers the finished set as one file, first where the browser cannot save into a folder, and the note beside the parts", async () => {
    current = status({ bundleUrl: "/__files__/tokb/export-e1.tar", bundleBytes: 3.2 * GB, infoUrl: "/__files__/toki/export-e1-info.txt" });
    renderPrepared();
    const one = await screen.findByRole("link", { name: /Download as one file \(3\.20 GB\)/ });
    expect(one).toHaveAttribute("href", "/__files__/tokb/export-e1.tar");
    expect(one).toHaveAttribute("download", "export-e1.tar");
    // Nothing else bursts the parts out: they stay as their own links.
    expect(screen.queryByRole("button", { name: /Download all|Download each part/ })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /About this backup/ })).toHaveAttribute("download", "export-e1-info.txt");
    // Plain parts: no word about encryption.
    expect(screen.queryByText(/\.age files/)).not.toBeInTheDocument();
  });

  it("offers no single file while the set is still being prepared", async () => {
    current = status({ phase: "packing", status: "building", parts: status().parts.slice(0, 2), manifestUrl: null, bundleUrl: null });
    renderPrepared();
    await screen.findByText(/Preparing your backup: part 3/);
    expect(screen.queryByRole("link", { name: /Download as one file/ })).not.toBeInTheDocument();
  });

  it("says once that encrypted parts open with the passphrase, in Player One or with the free age tool", async () => {
    current = status({ parts: status().parts.map((part) => ({ ...part, filename: `${part.filename}.age` })) });
    renderPrepared();
    expect(
      await screen.findByText("Encrypted with your passphrase (.age files). Player One opens them on restore; they also open with the free age tool."),
    ).toBeInTheDocument();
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

  it("with folders, offers the one file first and the folder beside it once the set is complete", async () => {
    vi.stubGlobal("showDirectoryPicker", vi.fn());
    current = status({ bundleUrl: "/__files__/tokb/export-e1.tar", bundleBytes: 3 * GB });
    renderPrepared();
    const one = await screen.findByRole("link", { name: /Download as one file/ });
    const folder = screen.getByRole("button", { name: "Download all to a folder" });
    expect(one.compareDocumentPosition(folder) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    vi.unstubAllGlobals();
  });

  it("takes the set without reading a part into the page", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const createObjectURL = vi.fn();
    URL.createObjectURL = createObjectURL;
    current = status({ bundleUrl: "/__files__/tokb/export-e1.tar", bundleBytes: 3 * GB });
    renderPrepared();
    // A plain link the browser saves by itself.
    const one = await screen.findByRole("link", { name: /Download as one file/ });
    expect(one.tagName).toBe("A");
    expect(one).toHaveAttribute("download", "export-e1.tar");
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
    fireEvent.click(screen.getByRole("button", { name: "Download each part as it appears" }));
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
      { kind: "masked", archivePath: "instance/rows/1p.db/engram_runs.jsonl", group: "table:1p.db:engram_runs" },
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
    expect(rows[4]).toHaveTextContent("table:1p.db:engram_runs");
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
