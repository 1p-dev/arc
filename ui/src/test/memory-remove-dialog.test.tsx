/** @vitest-environment jsdom */

/**
 * The Memories page's Remove dialog, and the question the operator ruling of
 * 2026-09-04 added to it: "deleting a memory space should ask whether or not to
 * delete fold also."
 *
 * Before it, removing a Space dropped the registry row and left the Space's
 * Fold project on the Fold server with nothing able to reach it. Deleting it
 * silently is the other wrong answer -- unlike the files, an index does not go
 * to a recoverable trash. So the dialog asks, unticked, and the wire always
 * carries an explicit answer: the gateway refuses a delete that leaves it open.
 */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  gateway: { request: vi.fn() },
  getMemoryStatus: vi.fn(),
  jobsApi: {
    getNamedWorkspace: vi.fn(),
    listNamedWorkspaces: vi.fn(),
    listRemotes: vi.fn(),
    uploadNamedWorkspaceFile: vi.fn(),
  },
  project: { enabled: false, ready: true, scopeProjectId: undefined, lastProjectId: null },
}));

vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => state.project }));
vi.mock("@/gateway/jobsApi", () => ({ useJobsApi: () => state.jobsApi }));

vi.mock("@/gateway/foldApi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/gateway/foldApi")>();
  // One object, not a fresh one per render: the real useFoldApi is memoised,
  // and a mock that is not would fake a re-render storm the component never
  // sees in the app.
  const api = { getMemoryStatus: state.getMemoryStatus };
  return { ...actual, useFoldApi: () => api };
});

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

import { GatewayContext } from "@/gateway/store";
import type { MemorySystemDetail } from "@/monitors/memory-systems";
import { RemoveSpaceDialog } from "@/pages/Memories";

function detailFor(foldProject: string | null): MemorySystemDetail {
  return {
    slug: "work-notes",
    workspace_path: "/srv/workspaces/memory-systems",
    system_root: "/srv/workspaces/memory-systems/memories/work-notes",
    audience: "internal",
    purpose: null,
    title: "Work notes",
    summary: null,
    categories: [],
    access_json: { audience: "internal", owners: [], agents: {} },
    fold_project: foldProject,
    fold_project_id: foldProject ? "fp-1" : null,
    fold_endpoint_url: null,
    fold_token_var: null,
    is_legacy_engram: false,
    created_at: "2026-09-01T00:00:00.000Z",
    updated_at: "2026-09-01T00:00:00.000Z",
    last_indexed: null,
    threshold_files: 10,
    threshold_minutes: 60,
    sleep_enabled: true,
    last_sleep_at: null,
    readme_md: null,
    read_md: null,
    write_md: null,
  } as MemorySystemDetail;
}

function renderDialog(foldProject: string | null) {
  const onDeleted = vi.fn();
  render(
    <GatewayContext.Provider value={state.gateway as never}>
      <RemoveSpaceDialog
        detail={detailFor(foldProject)}
        open
        onOpenChange={() => undefined}
        onDeleted={onDeleted}
      />
    </GatewayContext.Provider>,
  );
  return { onDeleted };
}

function deleteParams() {
  const call = state.gateway.request.mock.calls.find(([method]) => method === "memory_systems.delete");
  return call?.[1] as Record<string, unknown> | undefined;
}

beforeEach(() => {
  vi.clearAllMocks();
  state.gateway.request.mockResolvedValue({
    ok: true,
    payload: { ok: true, trashed_to: null, fold_project: null, fold_project_deleted: null },
  });
  state.getMemoryStatus.mockResolvedValue({ slug: "work-notes", memory_count: 1204 });
});

describe("the Remove dialog and the Space's Fold project", () => {
  it("asks about the index, unticked, with its size", async () => {
    renderDialog("work-notes-idx");

    const box = await screen.findByRole("checkbox", { name: /Also delete its Fold project/ });
    expect(box).not.toBeChecked();
    await waitFor(() => expect(screen.getByText(/1,204 memories/)).toBeInTheDocument());
    // The sentence that makes the tick an informed one: the files come back
    // from trash, the index does not.
    expect(
      screen.getByText(/cannot be undone even if the Space is restored from Trash/),
    ).toBeInTheDocument();
  });

  it("keeps the index when the box is left alone", async () => {
    renderDialog("work-notes-idx");
    await screen.findByRole("checkbox", { name: /Also delete its Fold project/ });

    fireEvent.click(screen.getByRole("button", { name: /Unregister/ }));

    // Explicit false, never absent: the gateway refuses a delete that leaves
    // the question open, and "unticked" is an answer the operator gave.
    await waitFor(() => expect(deleteParams()).toEqual({
      slug: "work-notes", trash: false, delete_fold_project: false,
    }));
  });

  it("deletes the index when the box is ticked", async () => {
    const { onDeleted } = renderDialog("work-notes-idx");

    fireEvent.click(await screen.findByRole("checkbox", { name: /Also delete its Fold project/ }));
    // The button says what the ticks add up to, so nobody confirms a delete
    // whose scope they cannot see.
    fireEvent.click(await screen.findByRole("button", { name: "Unregister and delete index" }));

    await waitFor(() => expect(deleteParams()).toEqual({
      slug: "work-notes", trash: false, delete_fold_project: true,
    }));
    await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1));
  });

  it("asks nothing about an index a Space does not have", async () => {
    renderDialog(null);

    expect(screen.queryByRole("checkbox", { name: /Fold project/ })).not.toBeInTheDocument();
    // And does not go looking for a size it has no use for.
    expect(state.getMemoryStatus).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /Unregister/ }));

    await waitFor(() => expect(deleteParams()).toEqual({
      slug: "work-notes", trash: false, delete_fold_project: false,
    }));
  });
});
