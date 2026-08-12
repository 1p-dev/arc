/** @vitest-environment jsdom */

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import PageShell from "@/components/PageShell";

describe("PageShell page header order", () => {
  it("renders sticky submenu controls before the title block and page content", () => {
    render(
      <PageShell
        pageHeader={<h1>Page title</h1>}
        stickyHeader={<div>Tabs and filters</div>}
      >
        <div>Page content</div>
      </PageShell>,
    );

    const heading = screen.getByRole("heading", { name: "Page title" });
    const controls = screen.getByText("Tabs and filters");
    const content = screen.getByText("Page content");
    const stickyLayer = controls.closest("[data-page-shell-sticky-header]");

    expect(controls.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(heading.compareDocumentPosition(content) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(stickyLayer).toHaveClass("z-20");
  });
});
