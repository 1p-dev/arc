/** @vitest-environment jsdom */

/**
 * When Fold isn't answering, a Memory Space's binding is filed as
 * `dead_binding` (`getProject` throws). The Fold tab and its header pill must
 * then say Fold is not answering (keeping the self-hosted smoke-check hint on
 * self-hosted installs only) and omit repair actions that can only fail, while
 * a truly dead binding (Fold answering, project missing) still offers repair.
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
    repairMemoryBinding: vi.fn(),
  },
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
vi.mock("@/components/fold/FoldUnindexedStrip", () => ({ FoldUnindexedStrip: () => null }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import { foldBindingPresentation, foldTabServerNotAnswering } from "@/components/fold/FoldRuntimeUi";
import type { FoldStatus, MemorySystemFoldStatus } from "@/gateway/foldApi";
import { FoldBindingPill, MemoryFoldTab } from "@/pages/Memories";

const DETAIL = {
  slug: "team-notes",
  title: "Team notes",
  fold_project: "team-notes",
  fold_project_id: "p1",
} as never;

function binding(
  health: MemorySystemFoldStatus["health"],
  overrides: Partial<MemorySystemFoldStatus> = {},
): MemorySystemFoldStatus {
  return {
    slug: "team-notes",
    configured: true,
    health,
    fold_project: "team-notes",
    fold_project_id: "p1",
    shared_with_workspace: false,
    project_slug: health === "live" ? "team-notes" : null,
    root_path: health === "live" ? "/memories/team-notes" : null,
    memory_count: health === "live" ? 42 : null,
    expected_root: "/memories/team-notes",
    source_files: 3,
    last_indexed: null,
    error: health === "dead_binding" ? "fetch failed" : undefined,
    ...overrides,
  };
}

function hint() {
  return document.querySelector("[data-fold-not-answering-hint]");
}

async function renderFoldTab() {
  render(
    <MemoryRouter>
      <MemoryFoldTab detail={DETAIL} />
    </MemoryRouter>,
  );
  await screen.findByText("Status and controls");
}

describe("MemoryFoldTab: no repair actions when Fold isn't answering", () => {
  beforeEach(() => {
    state.api.getStatus.mockReset();
    state.api.getMemoryStatus.mockReset();
    state.api.getMemoryUsage.mockReset().mockResolvedValue(null);
    state.api.repairMemoryBinding.mockReset();
    state.poll = null;
  });

  it("shows Not answering, keeps the self-hosted hint, and hides Repair connection when self-hosted Fold is down", async () => {
    state.api.getMemoryStatus.mockResolvedValue(binding("dead_binding"));
    state.api.getStatus.mockResolvedValue({ configured: true, healthy: false, selfHosted: true });

    await renderFoldTab();

    await waitFor(() => expect(screen.getByText("Not answering")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: /Repair connection/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Pause indexing/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Resume indexing/i })).toBeNull();
    expect(screen.getByRole("button", { name: /Index changes/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /Full re-index/i })).toBeDisabled();
    expect(screen.queryByText("Repair the search connection before checking its index.")).toBeNull();
    expect(screen.queryByText("Needs attention")).toBeNull();
    expect(hint()).toHaveTextContent(HINT, { normalizeWhitespace: true });
    expect(screen.queryByText("Search this memory")).toBeNull();
  });

  it("shows Not answering and hides Repair connection without the self-hosted hint on a hosted install when Fold is down", async () => {
    state.api.getMemoryStatus.mockResolvedValue(binding("dead_binding"));
    state.api.getStatus.mockResolvedValue({ configured: true, healthy: false });

    await renderFoldTab();

    await waitFor(() => expect(screen.getByText("Not answering")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: /Repair connection/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Pause indexing/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Resume indexing/i })).toBeNull();
    expect(screen.getByRole("button", { name: /Index changes/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /Full re-index/i })).toBeDisabled();
    expect(screen.queryByText("Repair the search connection before checking its index.")).toBeNull();
    expect(hint()).toBeNull();
  });

  it.each<[string, FoldStatus]>([
    ["self-hosted", { configured: true, healthy: true, selfHosted: true }],
    ["hosted", { configured: true, healthy: true }],
  ])("still offers Repair connection for a truly dead binding when Fold answers (%s)", async (_label, server) => {
    state.api.getMemoryStatus.mockResolvedValue(binding("dead_binding"));
    state.api.getStatus.mockResolvedValue(server);

    await renderFoldTab();
    await waitFor(() => expect(state.api.getStatus).toHaveBeenCalledTimes(1));

    expect(screen.getByText("Needs attention")).toBeInTheDocument();
    expect(screen.getByText("Repair the search connection before checking its index.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Repair connection/i })).toBeEnabled();
    expect(screen.queryByText("Not answering")).toBeNull();
    expect(hint()).toBeNull();
  });

  it.each(["half_binding", "stale_root", "endpoint_mismatch"] as const)(
    "keeps Repair connection without calling fold.status on %s",
    async (health) => {
      state.api.getMemoryStatus.mockResolvedValue(binding(health));
      state.api.getStatus.mockResolvedValue({ configured: true, healthy: false, selfHosted: true });

      await renderFoldTab();

      expect(state.api.getStatus).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: /Repair connection/i })).toBeEnabled();
      expect(screen.queryByText("Not answering")).toBeNull();
    },
  );

  it("leaves a healthy Fold unchanged", async () => {
    state.api.getMemoryStatus.mockResolvedValue(
      binding("live", {
        runtime: { runtime_id: "rt-1", status: "ready", memory_count: 42, source_files: 3 },
      }),
    );

    await renderFoldTab();

    expect(state.api.getStatus).not.toHaveBeenCalled();
    expect(screen.getByText("Ready")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Pause indexing/i })).toBeEnabled();
    expect(screen.getByRole("button", { name: /Index changes/i })).toBeEnabled();
    expect(screen.getByRole("button", { name: /Full re-index/i })).toBeEnabled();
    expect(screen.queryByRole("button", { name: /Repair connection/i })).toBeNull();
    expect(hint()).toBeNull();
  });

  it("restores Repair connection when a later poll sees Fold answer on a still-dead binding", async () => {
    state.api.getMemoryStatus.mockResolvedValue(binding("dead_binding"));
    state.api.getStatus
      .mockResolvedValueOnce({ configured: true, healthy: false, selfHosted: true })
      .mockResolvedValueOnce({ configured: true, healthy: true, selfHosted: true });

    await renderFoldTab();
    await waitFor(() => expect(screen.getByText("Not answering")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: /Repair connection/i })).toBeNull();

    await act(async () => {
      await state.poll?.();
    });

    await waitFor(() => expect(screen.getByRole("button", { name: /Repair connection/i })).toBeEnabled());
    expect(screen.queryByText("Not answering")).toBeNull();
    expect(hint()).toBeNull();
  });

  it("falls back to Repair connection when fold.status fails", async () => {
    state.api.getMemoryStatus.mockResolvedValue(binding("dead_binding"));
    state.api.getStatus.mockRejectedValue(new Error("gateway"));

    await renderFoldTab();
    await waitFor(() => expect(state.api.getStatus).toHaveBeenCalledTimes(1));

    expect(screen.getByRole("button", { name: /Repair connection/i })).toBeEnabled();
    expect(screen.queryByText("Not answering")).toBeNull();
    expect(hint()).toBeNull();
  });
});

describe("FoldBindingPill: no repair button when Fold isn't answering", () => {
  beforeEach(() => {
    state.api.getStatus.mockReset();
    state.api.getMemoryStatus.mockReset();
    state.api.repairMemoryBinding.mockReset();
  });

  it.each<[string, FoldStatus]>([
    ["self-hosted", { configured: true, healthy: false, selfHosted: true }],
    ["hosted", { configured: true, healthy: false }],
  ])("shows Not answering and hides Repair connection when Fold is down (%s)", async (_label, server) => {
    state.api.getMemoryStatus.mockResolvedValue(binding("dead_binding"));
    state.api.getStatus.mockResolvedValue(server);

    render(
      <MemoryRouter>
        <FoldBindingPill detail={DETAIL} />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText(/Not answering/)).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: /Repair connection/i })).toBeNull();
    expect(screen.queryByText(/Needs repair/)).toBeNull();
  });

  it.each<[string, FoldStatus]>([
    ["self-hosted", { configured: true, healthy: true, selfHosted: true }],
    ["hosted", { configured: true, healthy: true }],
  ])("keeps Needs repair and Repair connection for a truly dead binding (%s)", async (_label, server) => {
    state.api.getMemoryStatus.mockResolvedValue(binding("dead_binding"));
    state.api.getStatus.mockResolvedValue(server);

    render(
      <MemoryRouter>
        <FoldBindingPill detail={DETAIL} />
      </MemoryRouter>,
    );

    await waitFor(() => expect(state.api.getStatus).toHaveBeenCalledTimes(1));
    expect(screen.getByText(/Needs repair/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Repair connection/i })).toBeEnabled();
    expect(screen.queryByText(/Not answering/)).toBeNull();
  });

  it.each(["half_binding", "stale_root", "endpoint_mismatch"] as const)(
    "keeps Repair connection without calling fold.status on %s",
    async (health) => {
      state.api.getMemoryStatus.mockResolvedValue(binding(health));
      state.api.getStatus.mockResolvedValue({ configured: true, healthy: false, selfHosted: true });

      render(
        <MemoryRouter>
          <FoldBindingPill detail={DETAIL} />
        </MemoryRouter>,
      );

      expect(await screen.findByRole("button", { name: /Repair connection/i })).toBeEnabled();
      expect(state.api.getStatus).not.toHaveBeenCalled();
      expect(screen.queryByText(/Not answering/)).toBeNull();
    },
  );

  it("leaves a healthy Fold unchanged", async () => {
    state.api.getMemoryStatus.mockResolvedValue(
      binding("live", {
        runtime: { runtime_id: "rt-1", status: "ready", memory_count: 42, source_files: 3 },
      }),
    );

    render(
      <MemoryRouter>
        <FoldBindingPill detail={DETAIL} />
      </MemoryRouter>,
    );

    expect(await screen.findByText(/Ready/)).toBeInTheDocument();
    expect(screen.getByText(/42 memories/)).toBeInTheDocument();
    expect(state.api.getStatus).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /Repair connection/i })).toBeNull();
  });

  it("falls back to Repair connection when fold.status fails", async () => {
    state.api.getMemoryStatus.mockResolvedValue(binding("dead_binding"));
    state.api.getStatus.mockRejectedValue(new Error("gateway"));

    render(
      <MemoryRouter>
        <FoldBindingPill detail={DETAIL} />
      </MemoryRouter>,
    );

    await waitFor(() => expect(state.api.getStatus).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("button", { name: /Repair connection/i })).toBeEnabled();
    expect(screen.queryByText(/Not answering/)).toBeNull();
  });

  it("ignores a slow down reading from a previous Space after switching slugs", async () => {
    let finishFirst: (server: FoldStatus) => void = () => undefined;
    state.api.getMemoryStatus
      .mockResolvedValueOnce(binding("dead_binding"))
      .mockResolvedValueOnce(binding("dead_binding", { slug: "other-space" }));
    state.api.getStatus
      .mockReturnValueOnce(new Promise<FoldStatus>((resolve) => (finishFirst = resolve)))
      .mockResolvedValueOnce({ configured: true, healthy: true });

    const { rerender } = render(
      <MemoryRouter>
        <FoldBindingPill detail={DETAIL} />
      </MemoryRouter>,
    );
    await waitFor(() => expect(state.api.getStatus).toHaveBeenCalledTimes(1));

    const otherDetail = {
      slug: "other-space",
      title: "Other space",
      fold_project: "other-space",
      fold_project_id: "p2",
    } as never;
    rerender(
      <MemoryRouter>
        <FoldBindingPill detail={otherDetail} />
      </MemoryRouter>,
    );
    await waitFor(() => expect(state.api.getStatus).toHaveBeenCalledTimes(2));

    await act(async () => {
      finishFirst({ configured: true, healthy: false, selfHosted: true });
      await Promise.resolve();
    });

    expect(screen.getByRole("button", { name: /Repair connection/i })).toBeEnabled();
    expect(screen.queryByText(/Not answering/)).toBeNull();
  });
});

describe("foldBindingPresentation and foldTabServerNotAnswering", () => {
  const downSelfHosted: FoldStatus = { configured: true, healthy: false, selfHosted: true };
  const downHosted: FoldStatus = { configured: true, healthy: false };

  it("keeps Needs repair when no server reading is passed", () => {
    expect(foldBindingPresentation(binding("dead_binding"))).toEqual({
      label: "Needs repair",
      description: "Repair the search connection before checking its index.",
      tone: "error",
    });
  });

  it("returns Not answering with no repair copy for dead_binding when Fold is down", () => {
    expect(foldBindingPresentation(binding("dead_binding"), downSelfHosted)).toEqual({
      label: "Not answering",
      description: "",
      tone: "error",
    });
    expect(foldBindingPresentation(binding("dead_binding"), downHosted)).toEqual({
      label: "Not answering",
      description: "",
      tone: "error",
    });
  });

  it("recognises Fold down only on dead_binding with configured=true and healthy=false", () => {
    expect(foldTabServerNotAnswering(binding("dead_binding"), downSelfHosted)).toBe(true);
    expect(foldTabServerNotAnswering(binding("dead_binding"), downHosted)).toBe(true);
    expect(foldTabServerNotAnswering(binding("dead_binding"), { configured: true, healthy: true })).toBe(false);
    expect(foldTabServerNotAnswering(binding("dead_binding"), { configured: false, healthy: false })).toBe(false);
    expect(foldTabServerNotAnswering(binding("dead_binding"), null)).toBe(false);
    for (const health of ["live", "half_binding", "stale_root", "endpoint_mismatch", "unknown", "unbound"] as const) {
      expect(foldTabServerNotAnswering(binding(health), downSelfHosted)).toBe(false);
    }
  });
});
