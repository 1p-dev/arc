/** @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { UserFilePart } from "@/components/assistant-ui/thread/message-parts";
import { filePartLink } from "@/lib/file-part-link";

afterEach(cleanup);

function filePart(data: string) {
  render(<UserFilePart data={data} filename="report.pdf" mimeType="application/pdf" />);
  return document.querySelectorAll("a");
}

describe("a file part's link in a chat", () => {
  // The URL comes with the message. A `download` link to another origin is followed in this tab, so it opens in a
  // new tab instead.
  for (const data of ["https://evil.example/report.pdf", "//evil.example/report.pdf", "/\\evil.example/report.pdf"]) {
    it(`opens ${JSON.stringify(data)} in a new tab, never this one`, () => {
      const links = filePart(data);
      expect(links.length).toBe(2);
      for (const a of links) {
        expect(a.getAttribute("target")).toBe("_blank");
        expect(a.getAttribute("rel")).toBe("noopener noreferrer");
        expect(a.hasAttribute("download")).toBe(false);
        expect(new URL(a.href).origin).not.toBe(window.location.origin);
      }
      expect(screen.getByRole("link", { name: "Open report.pdf" })).toBeInTheDocument();
    });
  }

  for (const data of ["javascript:alert(1)", "vbscript:x", "blob:https://evil.example/1b2c"]) {
    it(`gives ${JSON.stringify(data)} no link, and still shows the file`, () => {
      expect(filePart(data).length).toBe(0);
      expect(screen.getByText("report.pdf")).toBeInTheDocument();
    });
  }

  it("downloads this site's files and inline data as before, in this tab", () => {
    for (const data of ["/api/files/report.pdf?sig=abc", `${window.location.origin}/api/files/report.pdf`, "data:application/pdf;base64,JVBERi0="]) {
      cleanup();
      const links = filePart(data);
      expect(links.length, data).toBe(2);
      for (const a of links) {
        expect(a.getAttribute("download"), data).toBe("report.pdf");
        expect(a.hasAttribute("target"), data).toBe(false);
      }
    }
    expect(screen.getByRole("link", { name: "Download report.pdf" })).toBeInTheDocument();
  });
});

describe("filePartLink", () => {
  it("keeps a same-origin blob and refuses a non-string or empty value", () => {
    const blob = `blob:${window.location.origin}/1b2c`;
    expect(filePartLink(blob)).toEqual({ href: blob, download: true });
    for (const value of [undefined, null, 1, "", "   "]) expect(filePartLink(value)).toBeNull();
  });

  it("downloads a same-origin path at its resolved URL", () => {
    expect(filePartLink("/a/../files/x.pdf")).toEqual({ href: `${window.location.origin}/files/x.pdf`, download: true });
  });
});
