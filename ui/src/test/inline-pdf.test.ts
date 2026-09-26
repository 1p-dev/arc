import { describe, expect, it } from "vitest";
import { canShowPdfInFrame, pdfDownloadName } from "@/lib/inline-pdf";

// #872: iOS and Android show nothing for a PDF in a frame, so those get a card
// with Open and Download instead.

const UA = {
  chromeDesktop:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
  safariMac:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
  iphone:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
  ipad: "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  android:
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36",
};

describe("canShowPdfInFrame", () => {
  it("is true on desktop browsers", () => {
    expect(canShowPdfInFrame({ userAgent: UA.chromeDesktop, maxTouchPoints: 0, pdfViewerEnabled: true })).toBe(true);
    expect(canShowPdfInFrame({ userAgent: UA.safariMac, maxTouchPoints: 0, pdfViewerEnabled: true })).toBe(true);
  });

  it("is false on iPhone and iPad, even though iOS reports a PDF viewer", () => {
    expect(canShowPdfInFrame({ userAgent: UA.iphone, maxTouchPoints: 5, pdfViewerEnabled: true })).toBe(false);
    expect(canShowPdfInFrame({ userAgent: UA.ipad, maxTouchPoints: 5, pdfViewerEnabled: true })).toBe(false);
  });

  it("is false on an iPad asking for the desktop site with a Mac user agent", () => {
    expect(canShowPdfInFrame({ userAgent: UA.safariMac, maxTouchPoints: 5, pdfViewerEnabled: true })).toBe(false);
  });

  it("is false on Android", () => {
    expect(canShowPdfInFrame({ userAgent: UA.android, maxTouchPoints: 5 })).toBe(false);
  });

  it("is false wherever the browser says it has no PDF viewer", () => {
    expect(canShowPdfInFrame({ userAgent: UA.chromeDesktop, pdfViewerEnabled: false })).toBe(false);
  });
});

describe("pdfDownloadName", () => {
  it("keeps a PDF's own name", () => {
    expect(pdfDownloadName("reports/Roberta Myler - Consultancy Profile.pdf")).toBe(
      "Roberta Myler - Consultancy Profile.pdf",
    );
  });

  it("names a PowerPoint's PDF rendering as a PDF", () => {
    expect(pdfDownloadName("deck.pptx")).toBe("deck.pdf");
  });

  it("falls back to a plain name", () => {
    expect(pdfDownloadName(undefined)).toBe("document.pdf");
  });
});
