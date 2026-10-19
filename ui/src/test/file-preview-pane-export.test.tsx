/** @vitest-environment jsdom */

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import FilePreviewPane from "@/components/right-panel/FilePreviewPane";
import { resetPdfCapabilitiesCache } from "@/lib/workspace-pdf";

/**
 * The preview's file menu offers Print and "Download as PDF" for the files
 * that convert, above the file's own actions (operator, 2026-10-19).
 */

const mocks = vi.hoisted(() => {
  const signedUrl = vi.fn(async (url: string) => `${url}&expires=1&sig=test`);
  const downloadNamedWorkspaceFile = vi.fn();
  return {
    signedUrl,
    downloadNamedWorkspaceFile,
    gateway: { httpBaseUrl: "https://gateway.example", token: "device-token", signedUrl }, // secret-scan-ok -- inert test fixture
    jobsApi: { downloadNamedWorkspaceFile },
  };
});

vi.mock("@/gateway/hooks", () => ({ useGateway: () => mocks.gateway }));
vi.mock("@/gateway/jobsApi", () => ({ useJobsApi: () => mocks.jobsApi }));
vi.mock("@/gateway/useOrchestrationEvents", () => ({ useOrchestrationEvents: () => {} }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/ClipboardContext", () => ({ useClipboard: () => ({ setClipboard: vi.fn() }) }));
vi.mock("@/components/right-panel/preview-pill-position", () => ({
  usePillPosition: () => [{ bottom: 12, right: 12 }, vi.fn()],
  savePillPos: vi.fn(),
}));
vi.mock("@/components/workspace/FileViewer", () => ({ default: () => <div data-testid="file-viewer" /> }));
vi.mock("@/components/RowActionsMenu", () => ({
  RowActionsDropdown: ({
    items,
    arrow,
    arrowPadding,
  }: {
    items: Array<{ key: string; label: string; disabled?: boolean; hint?: string }>;
    arrow?: boolean;
    arrowPadding?: number;
  }) => (
    <ul data-testid="file-menu" data-arrow={String(arrow)} data-arrow-padding={String(arrowPadding)}>
      {items.map((item) => (
        <li key={item.key} data-disabled={item.disabled ? "true" : "false"} data-hint={item.hint ?? ""}>
          {item.label}
        </li>
      ))}
    </ul>
  ),
}));

const capabilities = {
  document: { available: true },
  office: { ".docx": { available: false, needs: "LibreOffice Writer" }, ".pptx": { available: true } },
};

function base64(text: string): string {
  return btoa(text);
}

async function renderFile(path: string): Promise<void> {
  render(<FilePreviewPane target={{ workspaceId: "ws-1", path }} mode="wide" onClose={() => {}} onOpenPath={() => {}} />);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function menuItems(): Array<{ label: string; disabled: boolean; hint: string }> {
  return Array.from(screen.getByTestId("file-menu").querySelectorAll("li")).map((item) => ({
    label: item.textContent ?? "",
    disabled: item.getAttribute("data-disabled") === "true",
    hint: item.getAttribute("data-hint") ?? "",
  }));
}

describe("the preview's file menu", () => {
  beforeEach(() => {
    resetPdfCapabilitiesCache();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(capabilities), { status: 200, headers: { "Content-Type": "application/json" } })),
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    mocks.downloadNamedWorkspaceFile.mockReset();
  });

  it("offers Print and Download as PDF for a Markdown file, above its own actions", async () => {
    mocks.downloadNamedWorkspaceFile.mockResolvedValue({ contentBase64: base64("# Notes\n"), mimeType: "text/markdown" });
    await renderFile("docs/notes.md");
    expect(menuItems().map((item) => item.label)).toEqual(["Print", "Download as PDF", "Rename", "Cut", "Copy", "Delete"]);
    expect(menuItems().every((item) => !item.disabled)).toBe(true);
    // The capabilities are asked with the device's token in the header, never through a signed link.
    const [url, init] = vi.mocked(fetch).mock.calls[0]!;
    expect(String(url)).toBe("https://gateway.example/__jobs__/workspace-pdf");
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer device-token");
  });

  it("offers a Word file Download as PDF alone, disabled and saying why on a host without Writer", async () => {
    mocks.downloadNamedWorkspaceFile.mockResolvedValue({
      contentBase64: base64("PK\u0003\u0004\u0000\u0000"),
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });
    await renderFile("docs/report.docx");
    expect(menuItems()[0]).toEqual({ label: "Download as PDF", disabled: true, hint: "needs Writer" });
    expect(menuItems().map((item) => item.label)).not.toContain("Print");
  });

  it("offers a PowerPoint deck Download as PDF, not its preview's PDF download", async () => {
    await renderFile("slides/deck.pptx");
    expect(menuItems()[0]).toEqual({ label: "Download as PDF", disabled: false, hint: "" });
    expect(menuItems().map((item) => item.label)).not.toContain("Print");
  });

  it("wears the shared nub, kept clear of the menu's ends by its corner radius alone", async () => {
    mocks.downloadNamedWorkspaceFile.mockResolvedValue({ contentBase64: base64("# Notes\n"), mimeType: "text/markdown" });
    await renderFile("docs/notes.md");
    const menu = screen.getByTestId("file-menu");
    expect(menu.getAttribute("data-arrow")).toBe("true");
    expect(menu.getAttribute("data-arrow-padding")).toBe("14");
  });

  it("offers nothing new for a file that does not convert", async () => {
    mocks.downloadNamedWorkspaceFile.mockResolvedValue({ contentBase64: base64("PK\u0003\u0004\u0000\u0000"), mimeType: "application/zip" });
    await renderFile("archive.zip");
    expect(menuItems().map((item) => item.label)).toEqual(["Rename", "Cut", "Copy", "Delete"]);
  });
});
