/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeGateway, memberRow, OTHER_SHARE_ID, SESSION, shareRow, type FakeGateway } from "./helpers/sharing-fixtures";

// A file tab's sharing (lanes/ui-chat.md "File tabs", D19): the Sharing
// submenu, Send changes after a successful save only, and "Shared by" on a
// member's tab. The shown file is matched by its own copy, never by name.

const mocks = vi.hoisted(() => ({
  gateway: null as unknown as FakeGateway,
  jobsApi: {
    downloadNamedWorkspaceFile: vi.fn(async () => ({ contentBase64: btoa("hello"), mimeType: "text/plain" })),
    uploadNamedWorkspaceFile: vi.fn(async () => undefined as unknown),
  },
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => mocks.gateway }));
vi.mock("@/gateway/jobsApi", () => ({ useJobsApi: () => mocks.jobsApi }));
vi.mock("@/gateway/useOrchestrationEvents", () => ({ useOrchestrationEvents: () => undefined }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/ClipboardContext", () => ({ useClipboard: () => ({ setClipboard: vi.fn() }) }));
vi.mock("@/components/RowActionsMenu", () => ({ RowActionsDropdown: () => null }));
vi.mock("@/components/workspace/FileViewer", () => ({
  default: ({ content }: { content: string }) => <div data-testid="file-viewer">{content}</div>,
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import FilePreviewPane from "@/components/right-panel/FilePreviewPane";
import { PanelControlsSlotProvider } from "@/components/panels/panel-controls-slot";
import type { PanelTab } from "@/components/panels/types";
import { resetSharesStoreForTest } from "@/components/sharing/shares-store";
import { useFileTabSharing } from "@/components/sharing/useFileTabSharing";

function fileTab(path: string, selected?: string): PanelTab {
  return {
    id: "tab-1",
    kind: "file",
    title: path,
    source: { workspaceId: "ws-1", path },
    ...(selected ? { view: { selected } } : {}),
    openedBy: "operator",
    openedAt: 1,
  };
}

function Harness({ sessionKey, tab }: { sessionKey: string | undefined; tab: PanelTab }) {
  const shown = typeof tab.view?.selected === "string" ? tab.view.selected : tab.source.path;
  const sharing = useFileTabSharing(sessionKey, tab, shown);
  return (
    <div>
      <output data-testid="has-sharing">{sharing ? "yes" : "no"}</output>
      <output data-testid="has-menu">{sharing?.pane.menuItem ? "yes" : "no"}</output>
      <output data-testid="has-send">{sharing?.pane.onSendChanges ? "yes" : "no"}</output>
      <div data-testid="menu">{sharing?.pane.menuItem?.submenu?.(() => undefined)}</div>
      {sharing?.surface}
    </div>
  );
}

function renderHarness(shares: Array<Record<string, unknown>>, tab: PanelTab, options: { noSession?: boolean } = {}) {
  const sessionKey = options.noSession ? undefined : SESSION;
  mocks.gateway = fakeGateway((method) =>
    method === "shares.list" ? { ok: true, shares } : { ok: true, share: shares[0] },
  );
  const slot = document.createElement("div");
  slot.setAttribute("data-testid", "band");
  document.body.appendChild(slot);
  render(
    <PanelControlsSlotProvider slot={slot}>
      <Harness sessionKey={sessionKey} tab={tab} />
    </PanelControlsSlotProvider>,
  );
  return { band: () => within(slot) };
}

beforeEach(() => {
  resetSharesStoreForTest();
  mocks.jobsApi.uploadNamedWorkspaceFile.mockReset();
  mocks.jobsApi.uploadNamedWorkspaceFile.mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
  resetSharesStoreForTest();
});

describe("the Sharing submenu", () => {
  it("lists the chat's shares with the file on in the one it is in", async () => {
    renderHarness([shareRow(), shareRow({ shareId: OTHER_SHARE_ID, name: "Board", documents: [] })], fileTab("docs/agreement.md"));
    const menu = await waitFor(() => {
      const found = screen.getByTestId("menu").querySelector<HTMLElement>("[data-file-sharing-menu]");
      expect(found?.querySelectorAll('[role="menuitemcheckbox"]').length).toBe(3);
      return found as HTMLElement;
    });
    expect(within(menu).getByRole("menuitemcheckbox", { name: /Lease/ })).toHaveAttribute("aria-checked", "true");
    expect(within(menu).getByRole("menuitemcheckbox", { name: /Board/ })).toHaveAttribute("aria-checked", "false");
    await act(async () => {
      fireEvent.click(within(menu).getByRole("menuitemcheckbox", { name: /Board/ }));
    });
    expect(mocks.gateway.calls("shares.update")).toEqual([{ shareId: OTHER_SHARE_ID, addTabs: [{ tabId: "tab-1" }] }]);
  });

  it("a share holding another file of this filename offers a disabled checkbox, and says why", async () => {
    renderHarness(
      [shareRow({ documents: [{ filename: "Agreement.md", state: "on", local: { workspaceId: "ws-1", path: "other/Agreement.md" } }] })],
      fileTab("docs/agreement.md"),
    );
    const item = await waitFor(() => screen.getByRole("menuitemcheckbox", { name: /Lease/ }));
    expect(item).toBeDisabled();
    expect(item.textContent).toContain("A file named agreement.md is already in Lease");
  });

  it("a tab stepped to a sibling offers no Sharing", async () => {
    renderHarness([shareRow()], fileTab("docs/agreement.md", "docs/notes.md"));
    await waitFor(() => expect(mocks.gateway.calls("shares.list")).toHaveLength(1));
    expect(screen.getByTestId("has-menu").textContent).toBe("no");
  });

  it("a Files tab showing the file it has open offers Sharing, and turning it on sends the Files tab's id", async () => {
    const folder: PanelTab = {
      id: "tab-9",
      kind: "folder",
      title: "Files",
      source: { workspaceId: "ws-1", path: "" },
      view: { selected: "docs/memo.md" },
      openedBy: "operator",
      openedAt: 1,
    };
    renderHarness([shareRow({ documents: [] })], folder);
    const menu = await waitFor(() => {
      const found = screen.getByTestId("menu").querySelector<HTMLElement>("[data-file-sharing-menu]");
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    await act(async () => {
      fireEvent.click(within(menu).getByRole("menuitemcheckbox", { name: /Lease/ }));
    });
    expect(mocks.gateway.calls("shares.update")).toEqual([{ shareId: shareRow().shareId, addTabs: [{ tabId: "tab-9" }] }]);
  });

  it("a Files tab with no file open offers no Sharing", async () => {
    const folder: PanelTab = { id: "tab-9", kind: "folder", title: "Files", source: { workspaceId: "ws-1", path: "docs" }, openedBy: "operator", openedAt: 1 };
    renderHarness([shareRow()], folder);
    await waitFor(() => expect(mocks.gateway.calls("shares.list").length).toBeGreaterThan(0));
    expect(screen.getByTestId("has-menu").textContent).toBe("no");
  });

  it("without a session key there is no Sharing, Send changes or Sends", async () => {
    renderHarness([shareRow()], fileTab("docs/agreement.md"), { noSession: true });
    expect(screen.getByTestId("has-sharing").textContent).toBe("no");
    expect(mocks.gateway.request).not.toHaveBeenCalled();
  });

  it("a member's tab says Shared by <installation> and offers Sends", async () => {
    const { band } = renderHarness(
      [shareRow({ role: "member", ownerInstallation: "Jake's Player One", members: [memberRow({ isOwner: true })] })],
      fileTab("docs/agreement.md"),
    );
    await waitFor(() => expect(band().getByText("Jake's Player One")).toBeTruthy());
    expect(document.querySelector("[data-share-shared-by]")?.textContent).toBe("Shared by Jake's Player One");
    expect(band().getByRole("button", { name: "Sends" })).toBeTruthy();
  });

  it("matches the file by its own copy, never by name: a same-named file elsewhere is not shared", async () => {
    renderHarness([shareRow()], fileTab("elsewhere/agreement.md"));
    await waitFor(() => expect(mocks.gateway.calls("shares.list")).toHaveLength(1));
    expect(screen.getByTestId("has-send").textContent).toBe("no");
    expect(document.querySelector("[data-share-shared-by]")).toBeNull();
  });
});

describe("Send changes on the band", () => {
  function renderPane(onSendChanges: () => void) {
    const slot = document.createElement("div");
    document.body.appendChild(slot);
    render(
      <PanelControlsSlotProvider slot={slot}>
        <FilePreviewPane
          target={{ workspaceId: "ws-1", path: "docs/agreement.txt" }}
          mode="wide"
          onClose={vi.fn()}
          onOpenPath={vi.fn()}
          sharing={{ onSendChanges }}
        />
      </PanelControlsSlotProvider>,
    );
    return within(slot);
  }

  it("saves first and sends only after the save succeeded", async () => {
    const onSendChanges = vi.fn();
    const band = renderPane(onSendChanges);
    await screen.findByTestId("file-viewer");
    fireEvent.click(band.getByRole("button", { name: "Edit agreement.txt" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Edit agreement.txt" }), { target: { value: "hello world" } });
    let resolveUpload: (value: unknown) => void = () => undefined;
    mocks.jobsApi.uploadNamedWorkspaceFile.mockImplementationOnce(() => new Promise((resolve) => (resolveUpload = resolve)));
    fireEvent.click(band.getByRole("button", { name: "Send changes" }));
    expect(onSendChanges).not.toHaveBeenCalled();
    await act(async () => resolveUpload(undefined));
    await waitFor(() => expect(onSendChanges).toHaveBeenCalledTimes(1));
    expect(mocks.jobsApi.uploadNamedWorkspaceFile).toHaveBeenCalledWith("ws-1", "docs/agreement.txt", btoa("hello world"));
  });

  it("a failed or refused save never sends", async () => {
    const onSendChanges = vi.fn();
    const band = renderPane(onSendChanges);
    await screen.findByTestId("file-viewer");
    fireEvent.click(band.getByRole("button", { name: "Edit agreement.txt" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Edit agreement.txt" }), { target: { value: "x" } });
    mocks.jobsApi.uploadNamedWorkspaceFile.mockRejectedValueOnce(new Error("invalid_workspace_path"));
    await act(async () => {
      fireEvent.click(band.getByRole("button", { name: "Send changes" }));
    });
    expect(onSendChanges).not.toHaveBeenCalled();
  });
});
