import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A copy the runtime refuses says why: the runtime's sentence names the file that stopped it (a hard link, found on
 * host.example.com on 2026-11-20 while checking #151). The paste used to catch the error and show only the entry's name, so
 * the operator saw "Failed to copy: t151" and nothing about the file inside it that was the cause.
 */

const REASON =
  "'t151/hard.txt' is a hard link (another name on the disk shares its file), and a copy never reads through one. Delete it or replace it with an ordinary file, then try again.";

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), info: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/gateway/useOrchestrationEvents", () => ({ useOrchestrationEvents: () => undefined }));
const api = vi.hoisted(() => ({
  listNamedWorkspaceFiles: vi.fn(async () => ({ root: "", path: "", entries: [] })),
  copyWorkspacePath: vi.fn(),
}));
vi.mock("@/gateway/jobsApi", () => ({ useJobsApi: () => api }));

import WorkspaceExplorer from "@/components/workspace/WorkspaceExplorer";
import { ClipboardProvider, useClipboard } from "@/contexts/ClipboardContext";

/** Puts the folder t151 of another workspace on the clipboard, as Copy in that workspace's listing does. */
function CopiedFromAnotherWorkspace() {
  const { setClipboard } = useClipboard();
  useEffect(() => {
    setClipboard({
      entries: [{ name: "t151", path: "t151", kind: "directory", childCount: 2, modifiedAt: "2026-11-20T00:00:00Z" }],
      sourceWorkspaceId: "testing",
      mode: "copy",
    });
  }, [setClipboard]);
  return null;
}

beforeEach(() => {
  localStorage.clear();
  toast.error.mockClear();
  api.copyWorkspacePath.mockReset();
});

describe("a paste the runtime refuses", () => {
  it("shows the runtime's reason under the toast, not only the entry's name", async () => {
    api.copyWorkspacePath.mockRejectedValue(new Error(REASON));
    render(
      <MemoryRouter>
        <ClipboardProvider>
          <CopiedFromAnotherWorkspace />
          <WorkspaceExplorer namedWorkspaceId="notes" mode="full" />
        </ClipboardProvider>
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByText("Paste here"));
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(api.copyWorkspacePath).toHaveBeenCalledWith("testing", "t151", "notes", "");
    expect(toast.error).toHaveBeenCalledWith("Failed to copy: t151", { description: REASON });
  });
});
