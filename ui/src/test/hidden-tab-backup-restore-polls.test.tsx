/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExportListItem, ExportStatusResponse, ImportStatusResponse } from "@/gateway/backupContracts";

const mocks = vi.hoisted(() => {
  const exportStatus = vi.fn<(exportId: string) => Promise<ExportStatusResponse>>();
  const listExports = vi.fn();
  const importStatus = vi.fn<(importId: string) => Promise<ImportStatusResponse>>();
  const previewImport = vi.fn<(importId: string) => Promise<unknown>>();
  const clickDownload = vi.fn();
  const gateway = { request: vi.fn() };
  const backupApi = {
    exportStatus,
    listExports,
    deleteExport: vi.fn(),
    importStatus,
    previewImport,
    createImport: vi.fn(),
    unlockImport: vi.fn(),
    planImport: vi.fn(),
    applyImport: vi.fn(),
    confirmPull: vi.fn(),
    goLive: vi.fn(),
    cancelImport: vi.fn(),
  };
  return {
    exportStatus,
    listExports,
    importStatus,
    previewImport,
    clickDownload,
    gateway,
    backupApi,
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => mocks.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

vi.mock("@/gateway/backupApi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/gateway/backupApi")>();
  return {
    ...actual,
    useBackupApi: () => mocks.backupApi,
  };
});

vi.mock("@/pages/backups/downloads", () => ({
  clickDownload: mocks.clickDownload,
}));

vi.mock("@/pages/backups/folder-download", () => ({
  canSaveToFolder: () => false,
  pickSaveFolder: vi.fn(),
  saveToFolder: vi.fn(),
}));

import { PreparedDownload } from "@/pages/backups/BackupTab";
import { ExportsList } from "@/pages/backups/ExportsList";
import { useRestoreFlow } from "@/pages/backups/restore/useRestoreFlow";

function setVisibility(value: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => value,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

function rollingStatus(exportId: string, partNumbers: number[]): ExportStatusResponse {
  return {
    exportId,
    status: "building",
    mode: "rollingWindow",
    phase: "packing",
    progress: { entitiesDone: partNumbers.length, entitiesTotal: 5 },
    parts: partNumbers.map((partNumber) => ({
      partNumber,
      filename: `backup-${exportId}-part-${partNumber}.tar`,
      bytes: 1024,
      sha256: null,
      state: "ready",
      downloadUrl: `/download/${exportId}/part-${partNumber}`,
    })),
    manifestUrl: null,
    infoUrl: null,
    bundleUrl: null,
    bundleBytes: null,
    expiresAt: null,
    skipped: [],
    skippedCount: 0,
    warnings: [],
    warningCount: 0,
    error: null,
  };
}

function importStatusFixture(overrides: Partial<ImportStatusResponse> = {}): ImportStatusResponse {
  return {
    importId: "imp-1",
    status: "uploading",
    phase: "receiving",
    source: "upload",
    progress: { entitiesDone: 0, entitiesTotal: 1 },
    parts: [],
    preview: null,
    hold: null,
    checklist: [],
    error: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  setVisibility("visible");
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  setVisibility("visible");
});

describe("backup and restore hidden-tab polling rules (T-1201)", () => {
  it("PreparedDownload keeps polling while hidden during an active rolling-window follow download", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let call = 0;
    mocks.exportStatus.mockImplementation(async (id) => {
      call += 1;
      return rollingStatus(id, call >= 2 ? [1, 2] : [1]);
    });

    render(<PreparedDownload exportId="exp-roll" onStartAnother={vi.fn()} />);

    const followBtn = await screen.findByRole("button", { name: /Download each part as it appears/i });
    fireEvent.click(followBtn);
    await waitFor(() => expect(mocks.clickDownload).toHaveBeenCalledTimes(1));

    const callsBeforeHide = mocks.exportStatus.mock.calls.length;
    act(() => setVisibility("hidden"));

    await act(async () => {
      vi.advanceTimersByTime(4_500);
    });

    expect(mocks.exportStatus.mock.calls.length).toBeGreaterThan(callsBeforeHide);
    await waitFor(() =>
      expect(mocks.clickDownload).toHaveBeenCalledWith(
        expect.objectContaining({ url: "/download/exp-roll/part-2" }),
      ),
    );
  });

  it("PreparedDownload pauses while hidden when not actively following a download and catches up on show", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mocks.exportStatus.mockImplementation(async (id) => rollingStatus(id, [1]));

    render(<PreparedDownload exportId="exp-watch" onStartAnother={vi.fn()} />);
    await waitFor(() => expect(mocks.exportStatus).toHaveBeenCalledTimes(1));

    act(() => setVisibility("hidden"));
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(mocks.exportStatus).toHaveBeenCalledTimes(1);

    act(() => setVisibility("visible"));
    await waitFor(() => expect(mocks.exportStatus).toHaveBeenCalledTimes(2));
  });

  it("ExportsList building row keeps polling while hidden during an active follow download", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const item: ExportListItem = {
      exportId: "exp-row-1",
      kind: "full",
      createdAt: "2026-12-01T13:00:00.000Z",
      status: "building",
      includesSecrets: false,
      encrypted: false,
      partCount: 2,
      totalBytes: 2048,
      section: null,
      selection: {},
      expiresAt: null,
      error: null,
    };
    mocks.listExports.mockResolvedValue({ items: [item], nextCursor: null });

    let call = 0;
    mocks.exportStatus.mockImplementation(async (id) => {
      call += 1;
      return rollingStatus(id, call >= 2 ? [1, 2] : [1]);
    });

    render(<ExportsList kind="full" label="Past backups" />);

    const followBtn = await screen.findByRole("button", { name: /Download each part/i });
    fireEvent.click(followBtn);
    await waitFor(() => expect(mocks.clickDownload).toHaveBeenCalledTimes(1));

    const callsBeforeHide = mocks.exportStatus.mock.calls.length;
    act(() => setVisibility("hidden"));

    await act(async () => {
      vi.advanceTimersByTime(6_500);
    });

    expect(mocks.exportStatus.mock.calls.length).toBeGreaterThan(callsBeforeHide);
    await waitFor(() =>
      expect(mocks.clickDownload).toHaveBeenCalledWith(
        expect.objectContaining({ url: "/download/exp-row-1/part-2" }),
      ),
    );
  });

  it("useRestoreFlow keeps polling while hidden mid-operation so staged imports still trigger previewImport", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let call = 0;
    mocks.importStatus.mockImplementation(async () => {
      call += 1;
      return call === 1
        ? importStatusFixture({ status: "uploading", phase: "receiving" })
        : importStatusFixture({ status: "staged", phase: "receiving" });
    });
    mocks.previewImport.mockResolvedValue({});

    renderHook(() => useRestoreFlow({ intent: "restore", importId: "imp-1" }));
    await waitFor(() => expect(mocks.importStatus).toHaveBeenCalledTimes(1));

    act(() => setVisibility("hidden"));
    await act(async () => {
      vi.advanceTimersByTime(4_500);
    });

    expect(mocks.importStatus.mock.calls.length).toBeGreaterThan(1);
    await waitFor(() => expect(mocks.previewImport).toHaveBeenCalledWith("imp-1"));
  });

  it("useRestoreFlow pauses while hidden once settled on preview and catches up on show", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mocks.importStatus.mockResolvedValue(
      importStatusFixture({
        status: "previewed",
        phase: "previewing",
        preview: {
          summary: {
            sourceRuntimeVersion: "4.0.47",
            restoredBytes: 1024,
            hasInstanceEntity: true,
            encrypted: false,
            entityCount: 1,
          },
          blockers: [],
          builtInsReplaced: [],
          fresh: null,
        } as unknown as ImportStatusResponse["preview"],
      }),
    );

    const { result } = renderHook(() => useRestoreFlow({ intent: "restore", importId: "imp-2" }));
    await waitFor(() => expect(result.current.state.phase).toBe("preview"));
    const callsWhenSettled = mocks.importStatus.mock.calls.length;

    act(() => setVisibility("hidden"));
    await act(async () => {
      vi.advanceTimersByTime(30_000);
    });
    expect(mocks.importStatus.mock.calls.length).toBe(callsWhenSettled);

    act(() => setVisibility("visible"));
    await waitFor(() => expect(mocks.importStatus.mock.calls.length).toBe(callsWhenSettled + 1));
  });
});
