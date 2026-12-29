/** @vitest-environment jsdom */

/**
 * Restore from files: every drop-zone state from fake File parts, the keyboard
 * path (Choose files does everything a drop does), the live region, and the
 * phone layout. The upload itself is `uploadWorkspaceFileHttp` with a backup
 * target, stubbed here; its request shape has its own test.
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agePart, fakeGateway, installBlobReaders, manifestFile, notABackup, rpcError, zipOfParts, zipPart } from "./backup-fixtures";

const state = vi.hoisted(() => ({
  gateway: null as unknown as ReturnType<typeof import("./backup-fixtures").fakeGateway>,
  mobile: false,
  upload: null as unknown as ReturnType<typeof vi.fn>,
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: () => undefined }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => state.mobile }));
vi.mock("@/hooks/useWakeLock", () => ({ useWakeLock: () => undefined }));
vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => ({ projects: [], selectedProjectId: "p1", pinnedProjectIds: new Set() }) }));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [] }));
vi.mock("@/lib/chat-attachment-store", () => ({
  uploadWorkspaceFileHttp: (...args: unknown[]) => state.upload(...args),
}));

import RestoreTab from "@/pages/backups/restore/RestoreTab";

beforeAll(() => installBlobReaders());

let unlockCalls: Array<Record<string, unknown>>;

beforeEach(() => {
  state.mobile = false;
  unlockCalls = [];
  // Uploads stay in flight unless a test resolves them.
  state.upload = vi.fn(() => new Promise(() => undefined));
  state.gateway = fakeGateway({
    "backup.import.create": () => ({ importId: "imp1", uploadTarget: { type: "backup-import", importId: "imp1" }, freeBytes: 10_000_000 }),
    "backup.import.status": () => ({
      importId: "imp1",
      status: "uploading",
      phase: "receiving",
      source: "upload",
      progress: { entitiesDone: 0, entitiesTotal: 0 },
      parts: [],
      preview: null,
      hold: null,
      checklist: [],
      error: null,
    }),
    "backup.import.cancel": () => ({ ok: true }),
    "backup.import.unlock": (params) => {
      unlockCalls.push(params);
      if (params.passphrase !== "correct horse battery") throw rpcError("wrong_passphrase");
      return { unlocked: true };
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function renderRestore() {
  return render(
    <MemoryRouter initialEntries={["/admin/backups/restore"]}>
      <RestoreTab intent="restore" />
    </MemoryRouter>,
  );
}

function Where() {
  const location = useLocation();
  return <div data-testid="where">{location.search}</div>;
}

function renderRestoreAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <RestoreTab intent="restore" />
      <Where />
    </MemoryRouter>,
  );
}

function zone() {
  return screen.getByTestId("restore-drop-zone");
}

function drop(files: File[]) {
  fireEvent.drop(zone(), { dataTransfer: { files, dropEffect: "copy" } });
}

function filesSection() {
  return within(screen.getByRole("region", { name: "Restore from files" }));
}

function liveRegion() {
  return screen.getByTestId("restore-live-region");
}

describe("the Restore tab's drop zone", () => {
  it("starts idle with a real Choose files button and an empty live region", () => {
    renderRestore();
    expect(zone()).toHaveAttribute("data-phase", "idle");
    expect(screen.getByRole("button", { name: "Choose files" })).toBeEnabled();
    expect(liveRegion()).toHaveAttribute("role", "status");
    expect(liveRegion()).toHaveTextContent("");
  });

  it("does everything from the keyboard: Choose files is the first stop, opens the picker, and chosen files upload", async () => {
    const click = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => undefined);
    const { container } = renderRestore();
    const button = screen.getByRole("button", { name: "Choose files" });
    // A native button in the tab order, the first focusable thing in the zone:
    // Enter and Space activate it without any script of ours.
    expect(button.tagName).toBe("BUTTON");
    expect(button).not.toHaveAttribute("tabindex", "-1");
    const focusables = zone().querySelectorAll("button, input:not([tabindex='-1']), [tabindex]:not([tabindex='-1'])");
    expect(focusables[0]).toBe(button);
    button.focus();
    expect(button).toHaveFocus();
    fireEvent.click(button);
    expect(click).toHaveBeenCalled();
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [zipPart("abc", 1)] } });
    await waitFor(() => expect(state.upload).toHaveBeenCalled());
    expect(zone()).toHaveAttribute("data-phase", "uploading");
    expect(liveRegion()).toHaveTextContent(/Uploading/);
  });

  it("highlights while files are dragged over it", () => {
    renderRestore();
    fireEvent.dragEnter(zone(), { dataTransfer: { files: [] } });
    expect(zone()).toHaveAttribute("data-phase", "draggingOver");
    expect(screen.getByText("Drop the files to add them")).toBeInTheDocument();
    fireEvent.dragLeave(zone(), { dataTransfer: { files: [] } });
    expect(zone()).toHaveAttribute("data-phase", "idle");
  });

  it("turns away a file that is not a backup, and ties the reason to the button", async () => {
    renderRestore();
    drop([notABackup("holiday.jpg")]);
    await waitFor(() => expect(zone()).toHaveAttribute("data-phase", "wrongFile"));
    const notice = filesSection().getByText(/isn't part of an Arc backup/).closest("div") as HTMLElement;
    expect(screen.getByRole("button", { name: "Choose files" }).getAttribute("aria-describedby")).toContain(notice.id);
    expect(liveRegion()).toHaveTextContent("That file isn't part of an Arc backup.");
    expect(state.upload).not.toHaveBeenCalled();
  });

  it("recognises the zip of parts the old Download all made", async () => {
    renderRestore();
    drop([zipOfParts("backup-abc.zip")]);
    await waitFor(() => expect(screen.getByText(/is a zip of backup parts/)).toBeInTheDocument());
  });

  it("identifies a renamed part by its part.json and uploads it under its canonical name", async () => {
    renderRestore();
    drop([zipPart("abc", 2, "backup (3).zip")]);
    await waitFor(() => expect(state.upload).toHaveBeenCalledTimes(1));
    const [, input] = state.upload.mock.calls[0] as [unknown, { target: unknown }];
    expect(input.target).toEqual({ type: "backup-import", importId: "imp1", filename: "export-abc-part-002.zip" });
    expect(state.gateway.request).toHaveBeenCalledWith("backup.import.create", expect.objectContaining({ source: "upload" }));
  });

  it("names the missing parts and a duplicate", async () => {
    state.upload = vi.fn(async (_gw: unknown, input: { file: File }) => ({ size: input.file.size }));
    renderRestore();
    drop([zipPart("abc", 1), zipPart("abc", 3)]);
    await waitFor(() => expect(filesSection().getByText(/Still needed:/)).toBeInTheDocument());
    expect(filesSection().getByText("part 2")).toBeInTheDocument();
    drop([zipPart("abc", 3, "export-abc-part-003 (1).zip")]);
    await waitFor(() => expect(filesSection().getByText(/is already here/)).toBeInTheDocument());
    await waitFor(() => expect(zone()).toHaveAttribute("data-phase", "missingPart"));
    expect(liveRegion()).toHaveTextContent("Still needed: part 2.");
  });

  it("asks which backup to restore when parts of two are dropped, then sends only that one", async () => {
    renderRestore();
    drop([zipPart("abc", 1), zipPart("def", 1)]);
    await waitFor(() => expect(zone()).toHaveAttribute("data-phase", "twoBackups"));
    expect(liveRegion()).toHaveTextContent("These files come from two different backups. Choose one.");
    expect(state.upload).not.toHaveBeenCalled();
    const choices = screen.getAllByRole("button", { name: /Backup made/ });
    expect(choices).toHaveLength(2);
    fireEvent.click(choices[1]);
    await waitFor(() => expect(state.upload).toHaveBeenCalledTimes(1));
    const [, input] = state.upload.mock.calls[0] as [unknown, { target: { filename: string } }];
    expect(input.target.filename).toMatch(/^export-(abc|def)-part-001\.zip$/);
  });

  it("checks the passphrase of an encrypted backup against its header before sending a byte", async () => {
    renderRestore();
    drop([agePart("export-abc-part-001.zip.age")]);
    const field = await screen.findByLabelText("Passphrase");
    expect(state.upload).not.toHaveBeenCalled();
    expect(liveRegion()).toHaveTextContent("This backup is encrypted. Enter its passphrase.");
    fireEvent.change(field, { target: { value: "wrong one" } });
    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
    await waitFor(() => expect(screen.getByText("That passphrase is wrong. Try again.")).toBeInTheDocument());
    expect(unlockCalls[0]).toMatchObject({ importId: "imp1", passphrase: "wrong one" });
    expect(typeof unlockCalls[0].ageHeaderBase64).toBe("string");
    expect(atob(unlockCalls[0].ageHeaderBase64 as string)).toMatch(/^age-encryption\.org\/v1\n[\s\S]*\n--- bWFjbWFjbWFj\n$/);
    fireEvent.change(screen.getByLabelText("Passphrase"), { target: { value: "correct horse battery" } });
    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
    await waitFor(() => expect(state.upload).toHaveBeenCalledTimes(1));
    const [, input] = state.upload.mock.calls[0] as [unknown, { target: { filename: string } }];
    expect(input.target.filename).toBe("export-abc-part-001.zip.age");
  });

  it("refuses an encrypted part that was renamed, since only its name identifies it", async () => {
    renderRestore();
    drop([agePart("my backup.age")]);
    await waitFor(() => expect(screen.getByText(/is encrypted and was renamed/)).toBeInTheDocument());
  });

  it("shows per-part progress as real progressbars, with pause and cancel", async () => {
    let report: ((loaded: number) => void) | null = null;
    state.upload = vi.fn(
      (_gw: unknown, input: { onProgress: (info: { loaded: number; total: number }) => void; file: File }) =>
        new Promise(() => {
          report = (loaded) => input.onProgress({ loaded, total: input.file.size });
        }),
    );
    renderRestore();
    drop([zipPart("abc", 1, undefined, 200), manifestFile("abc", 1)]);
    await waitFor(() => expect(state.upload).toHaveBeenCalled());
    // The manifest goes first, then the last part.
    const [, first] = state.upload.mock.calls[0] as [unknown, { target: { filename: string }; file: File }];
    expect(first.target.filename).toBe("export-abc.master-manifest.json");
    act(() => report?.(first.file.size / 2));
    const bars = screen.getAllByRole("progressbar");
    expect(bars.length).toBeGreaterThanOrEqual(3);
    expect(screen.getByRole("progressbar", { name: "Manifest upload" })).toHaveAttribute("aria-valuenow", "50");
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Resume" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(state.gateway.request).toHaveBeenCalledWith("backup.import.cancel", { importId: "imp1" }));
    await waitFor(() => expect(zone()).toHaveAttribute("data-phase", "idle"));
  });

  it("refuses up front when the parts will not fit", async () => {
    state.gateway = fakeGateway({
      "backup.import.create": () => ({ importId: "imp1", uploadTarget: { type: "backup-import", importId: "imp1" }, freeBytes: 10 }),
      "backup.import.status": () => ({
        importId: "imp1",
        status: "uploading",
        phase: "receiving",
        source: "upload",
        progress: { entitiesDone: 0, entitiesTotal: 0 },
        parts: [],
        preview: null,
        hold: null,
        checklist: [],
        error: null,
      }),
      "backup.import.cancel": () => ({ ok: true }),
    });
    renderRestore();
    drop([zipPart("abc", 1, undefined, 500)]);
    await waitFor(() => expect(screen.getByText("This backup won't fit on this instance")).toBeInTheDocument());
    expect(state.upload).not.toHaveBeenCalled();
  });

  it("says to upload the backup again when a restore fails, since its parts are used up", async () => {
    state.upload = vi.fn(async (_gw: unknown, input: { file: File }) => ({ size: input.file.size }));
    state.gateway = fakeGateway({
      "backup.import.create": () => ({ importId: "imp1", uploadTarget: { type: "backup-import", importId: "imp1" }, freeBytes: 10_000_000 }),
      "backup.import.status": () => ({
        importId: "imp1",
        status: "failed",
        phase: "applying",
        source: "upload",
        progress: { entitiesDone: 3, entitiesTotal: 9 },
        parts: [],
        preview: null,
        hold: null,
        checklist: [],
        error: "The restore could not write the chats.",
      }),
      "backup.import.cancel": () => ({ ok: true }),
    });
    renderRestore();
    drop([zipPart("abc", 1)]);
    expect(await screen.findByText("The restore could not write the chats.")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Start over and upload the backup again. If it stops at the same point again, don't delete the old Arc or the backup file, and write to support with the message above.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Retry/ })).not.toBeInTheDocument();
    expect(liveRegion()).toHaveTextContent("The restore stopped.");
  });

  it("puts the import in the URL, so a link lands on it where it is", async () => {
    renderRestoreAt("/admin/backups/restore");
    drop([zipPart("abc", 1)]);
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("?import=imp1"));
  });

  it("opens ?import=<id> where that import is", async () => {
    renderRestoreAt("/admin/backups/restore?import=imp1");
    await waitFor(() => expect(state.gateway.request).toHaveBeenCalledWith("backup.import.status", { importId: "imp1" }));
  });

  it("on a phone, says how big a backup is and keeps the Choose files button thumb-sized", () => {
    state.mobile = true;
    renderRestore();
    expect(screen.getByText("Choose the backup files")).toBeInTheDocument();
    expect(screen.getByText(/use Wi-Fi and keep this page open/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Choose files" }).className).toContain("h-11");
  });

  it("keeps the files list inside the zone's section with a label", async () => {
    renderRestore();
    drop([zipPart("abc", 1)]);
    const list = await screen.findByRole("list", { name: "Files" });
    expect(within(list).getByText("Part 1")).toBeInTheDocument();
  });
});
