/** @vitest-environment jsdom */

/**
 * The "Fold isn't answering" hint: one line telling a self-hosted operator to
 * run the smoke check. It shows only when the runtime says the install is
 * self-hosted (`fold.status.selfHosted`) and Fold is configured but down. A
 * hosted install never sends `selfHosted`, so it never shows there.
 */

import { act, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const HINT =
  "Memory search is off because Fold isn't answering. Run ./smoke-check.sh in your Arc install folder to see why.";

const state = vi.hoisted(() => ({
  api: {
    getStatus: vi.fn(),
    getMemoryStatus: vi.fn(),
    getMemoryUsage: vi.fn(),
  },
  /** The tab's status poll, kept so a test can fire the next one by hand. */
  poll: null as null | (() => Promise<void> | void),
}));

vi.mock("@/gateway/foldApi", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useFoldApi: () => state.api,
}));
vi.mock("@/gateway/hooks", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useGatewayStatus: () => ({ status: "connected" }),
}));
vi.mock("@/gateway/useVisiblePolling", () => ({
  useVisiblePolling: (fn: () => Promise<void> | void) => {
    state.poll = fn;
  },
}));
// The strip needs the site-assist provider and has nothing to do with the hint.
vi.mock("@/components/fold/FoldUnindexedStrip", () => ({ FoldUnindexedStrip: () => null }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import type { FoldStatus, MemorySystemFoldStatus } from "@/gateway/foldApi";
import { foldTabNotAnsweringHintShows } from "@/components/fold/FoldRuntimeUi";
import { FoldStatusSection } from "@/pages/fold/FoldStatusSection";
import { MemoryFoldTab } from "@/pages/Memories";

function hint() {
  return document.querySelector("[data-fold-not-answering-hint]");
}

function renderStatus(server: FoldStatus | null, serverFailed = false) {
  return render(
    <FoldStatusSection
      server={server}
      serverFailed={serverFailed}
      total={0}
      updating={0}
      paused={0}
      attention={0}
      usageTotal={0}
      range="24h"
      onRangeChange={() => undefined}
      unavailable={0}
      pausableCount={0}
      resumableCount={0}
      bulkBusy={false}
      onPauseAll={() => undefined}
      onResumeAll={() => undefined}
    />,
  );
}

describe("Fold Community page: not-answering hint", () => {
  it("shows the hint word for word on a self-hosted install whose Fold is down", () => {
    renderStatus({ configured: true, healthy: false, selfHosted: true });
    expect(screen.getByText("Not answering")).toBeInTheDocument();
    expect(hint()).toHaveTextContent(HINT, { normalizeWhitespace: true });
    expect(hint()?.querySelector("code")).toHaveTextContent("./smoke-check.sh");
  });

  it.each<[string, FoldStatus]>([
    ["selfHosted is absent (a hosted install)", { configured: true, healthy: false }],
    ["selfHosted is false", { configured: true, healthy: false, selfHosted: false }],
    ["Fold is healthy", { configured: true, healthy: true, selfHosted: true }],
    ["Fold is not configured", { configured: false, selfHosted: true }],
  ])("stays hidden when %s", (_label, server) => {
    renderStatus(server);
    expect(hint()).toBeNull();
  });

  it("stays hidden when the gateway call itself failed, even over a stale down reading", () => {
    renderStatus({ configured: true, healthy: false, selfHosted: true }, true);
    expect(hint()).toBeNull();
    renderStatus(null, true);
    expect(hint()).toBeNull();
  });
});

const DETAIL = { slug: "team-notes", title: "Team notes", fold_project: "team-notes", fold_project_id: "p1" } as never;

function binding(health: MemorySystemFoldStatus["health"]): MemorySystemFoldStatus {
  return {
    slug: "team-notes",
    configured: true,
    health,
    fold_project: "team-notes",
    fold_project_id: "p1",
    shared_with_workspace: false,
    project_slug: "team-notes",
    root_path: null,
    memory_count: null,
    expected_root: "/memories/team-notes",
    source_files: 0,
    last_indexed: null,
    error: health === "dead_binding" ? "fetch failed" : undefined,
  };
}

async function renderTab() {
  render(
    <MemoryRouter>
      <MemoryFoldTab detail={DETAIL} />
    </MemoryRouter>,
  );
  await screen.findByText("Repair the search connection before checking its index.");
}

describe("Memory Space Fold tab: not-answering hint", () => {
  beforeEach(() => {
    state.api.getStatus.mockReset();
    state.api.getMemoryStatus.mockReset();
    state.api.getMemoryUsage.mockReset().mockResolvedValue(null);
  });

  it("shows the hint on a dead binding when Fold itself is down on a self-hosted install", async () => {
    state.api.getMemoryStatus.mockResolvedValue(binding("dead_binding"));
    state.api.getStatus.mockResolvedValue({ configured: true, healthy: false, selfHosted: true });
    await renderTab();
    await waitFor(() => expect(hint()).toHaveTextContent(HINT, { normalizeWhitespace: true }));
  });

  it.each<[string, FoldStatus]>([
    ["selfHosted is absent (a hosted install)", { configured: true, healthy: false }],
    ["selfHosted is false", { configured: true, healthy: false, selfHosted: false }],
    ["Fold answers (the project is really gone)", { configured: true, healthy: true, selfHosted: true }],
    ["Fold is not configured", { configured: false, selfHosted: true }],
  ])("stays hidden on a dead binding when %s", async (_label, server) => {
    state.api.getMemoryStatus.mockResolvedValue(binding("dead_binding"));
    state.api.getStatus.mockResolvedValue(server);
    await renderTab();
    await waitFor(() => expect(state.api.getStatus).toHaveBeenCalledTimes(1));
    expect(hint()).toBeNull();
  });

  it("stays hidden when the server reading fails", async () => {
    state.api.getMemoryStatus.mockResolvedValue(binding("dead_binding"));
    state.api.getStatus.mockRejectedValue(new Error("gateway"));
    await renderTab();
    await waitFor(() => expect(state.api.getStatus).toHaveBeenCalledTimes(1));
    expect(hint()).toBeNull();
  });

  it("drops the hint when a later refresh fails, rather than keeping it beside the error", async () => {
    state.api.getMemoryStatus.mockResolvedValueOnce(binding("dead_binding"));
    state.api.getStatus.mockResolvedValue({ configured: true, healthy: false, selfHosted: true });
    await renderTab();
    await waitFor(() => expect(hint()).not.toBeNull());

    state.api.getMemoryStatus.mockRejectedValueOnce(new Error("gateway"));
    await act(async () => {
      await state.poll?.();
    });
    expect(await screen.findByText("Could not refresh the search index.")).toBeInTheDocument();
    expect(hint()).toBeNull();
  });

  it("ignores a slow down reading that lands after a newer reading saw Fold answer", async () => {
    let finishSlow: (server: FoldStatus) => void = () => undefined;
    state.api.getMemoryStatus.mockResolvedValue(binding("dead_binding"));
    state.api.getStatus
      .mockReturnValueOnce(new Promise<FoldStatus>((resolve) => (finishSlow = resolve)))
      .mockResolvedValueOnce({ configured: true, healthy: true, selfHosted: true });
    await renderTab();
    await waitFor(() => expect(state.api.getStatus).toHaveBeenCalledTimes(1));

    await act(async () => {
      await state.poll?.();
    });
    expect(state.api.getStatus).toHaveBeenCalledTimes(2);
    await act(async () => {
      finishSlow({ configured: true, healthy: false, selfHosted: true });
      await Promise.resolve();
    });
    expect(hint()).toBeNull();
  });

  it.each(["half_binding", "stale_root", "endpoint_mismatch"] as const)(
    "neither reads the server nor shows the hint on %s",
    async (health) => {
      state.api.getMemoryStatus.mockResolvedValue(binding(health));
      state.api.getStatus.mockResolvedValue({ configured: true, healthy: false, selfHosted: true });
      await renderTab();
      expect(state.api.getStatus).not.toHaveBeenCalled();
      expect(hint()).toBeNull();
    },
  );
});

describe("foldTabNotAnsweringHintShows", () => {
  const down: FoldStatus = { configured: true, healthy: false, selfHosted: true };

  it("holds only for a dead binding, whatever the server says", () => {
    expect(foldTabNotAnsweringHintShows(binding("dead_binding"), down)).toBe(true);
    for (const health of ["live", "half_binding", "stale_root", "endpoint_mismatch", "unknown", "unbound"] as const) {
      expect(foldTabNotAnsweringHintShows(binding(health), down)).toBe(false);
    }
    expect(foldTabNotAnsweringHintShows(null, down)).toBe(false);
    expect(foldTabNotAnsweringHintShows(binding("dead_binding"), null)).toBe(false);
  });
});
