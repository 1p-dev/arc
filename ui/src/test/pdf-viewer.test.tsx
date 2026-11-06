import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import FileViewer from "@/components/workspace/FileViewer";
import { PanelControlsSlotProvider } from "@/components/panels/panel-controls-slot";

// #872: the PDF viewer was a bare frame, which shows nothing on iOS and
// Android. Every device now gets Open and Download; phones get a card in place
// of the frame.

const IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const SIGNED = "https://mai.example/__jobs__/workspace-file?workspaceId=ws&path=a.pdf&sig=abc";
// "%PDF-1.4" plus padding, as base64: 1,200 bytes.
const PDF_BASE64 = btoa(`%PDF-1.4${" ".repeat(1192)}`);

const created: Blob[] = [];

const lastBlob = (): Blob | undefined => created[created.length - 1];

beforeEach(() => {
  created.length = 0;
  // jsdom has no object URLs; record each blob the viewer makes.
  URL.createObjectURL = vi.fn((blob: Blob) => {
    created.push(blob);
    return `blob:https://mai.example/${created.length}`;
  });
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function onPhone(): void {
  vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue(IPHONE);
}

function link(name: string): HTMLAnchorElement {
  return screen.getByRole("link", { name }) as HTMLAnchorElement;
}

describe("PDF viewer on a desktop browser", () => {
  it("in a tab, puts only Open on the band, since the band already carries the download (private-repo/1p/plans/panels/)", async () => {
    const slot = document.createElement("div");
    document.body.appendChild(slot);
    render(
      <PanelControlsSlotProvider slot={slot}>
        <FileViewer content="" mimeType="application/pdf" fileName="Profile.pdf" directUrl={SIGNED} />
      </PanelControlsSlotProvider>,
    );
    await screen.findByTitle("PDF preview");
    const open = slot.querySelector<HTMLAnchorElement>('a[aria-label="Open Profile.pdf in a new tab"]');
    expect(open?.getAttribute("href")).toBe(SIGNED);
    expect(open?.getAttribute("target")).toBe("_blank");
    // No row of Open and Download above the frame any more.
    expect(screen.queryByRole("link", { name: "Download" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Open" })).toBeNull();
    slot.remove();
  });

  it("frames a signed URL and offers Open and Download for it", async () => {
    render(<FileViewer content="" mimeType="application/pdf" fileName="Profile.pdf" directUrl={SIGNED} />);

    const frame = (await screen.findByTitle("PDF preview")) as HTMLIFrameElement;
    expect(frame.getAttribute("src")).toBe(SIGNED);
    expect(link("Open").getAttribute("href")).toBe(SIGNED);
    expect(link("Open").getAttribute("target")).toBe("_blank");
    expect(link("Download").getAttribute("href")).toBe(SIGNED);
    expect(link("Download").getAttribute("download")).toBe("Profile.pdf");
  });

  it("frames a PDF built from content as a PDF-typed blob, and can open it in a tab", async () => {
    render(<FileViewer content={PDF_BASE64} mimeType="application/pdf" fileName="deck.pptx" />);

    const frame = (await screen.findByTitle("PDF preview")) as HTMLIFrameElement;
    expect(frame.getAttribute("src")).toMatch(/^blob:/);
    expect(lastBlob()?.type).toBe("application/pdf");
    expect(link("Open").getAttribute("href")).toMatch(/^blob:/);
    // A PowerPoint preview is the deck rendered to PDF.
    expect(link("Download").getAttribute("download")).toBe("deck.pdf");
  });

  it("types a fetched PDF as a PDF whatever the response called it", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Blob(["%PDF-1.4"], { type: "text/html" }))),
    );
    render(
      <FileViewer content="" mimeType="application/pdf" fileName="a.pdf" directUrl={SIGNED} directUrlToken="token" />,
    );

    await screen.findByTitle("PDF preview");
    expect(lastBlob()?.type).toBe("application/pdf");
  });
});

describe("PDF viewer on a phone", () => {
  it("shows a card with the name, Open and Download instead of a blank frame", async () => {
    onPhone();
    render(
      <FileViewer
        content=""
        mimeType="application/pdf"
        fileName="roberta-profile/Roberta Myler - Consultancy Profile.pdf"
        directUrl={SIGNED}
      />,
    );

    await waitFor(() => expect(screen.getByText("Roberta Myler - Consultancy Profile.pdf")).toBeInTheDocument());
    expect(screen.queryByTitle("PDF preview")).toBeNull();
    // The signed URL survives a new tab, where the phone's own viewer shows it.
    expect(link("Open").getAttribute("href")).toBe(SIGNED);
    expect(link("Download").getAttribute("href")).toBe(SIGNED);
  });

  it("offers Download only for a PDF held as a blob, which a new tab cannot open", async () => {
    onPhone();
    render(<FileViewer content={PDF_BASE64} mimeType="application/pdf" fileName="notes.pdf" />);

    await waitFor(() => expect(screen.getByText("notes.pdf")).toBeInTheDocument());
    expect(screen.getByText("PDF · 1.2 KB")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Open" })).toBeNull();
    expect(link("Download").getAttribute("href")).toMatch(/^blob:/);
    expect(link("Download").getAttribute("download")).toBe("notes.pdf");
  });
});
