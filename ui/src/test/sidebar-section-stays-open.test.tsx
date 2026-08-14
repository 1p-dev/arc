/** @vitest-environment jsdom */

import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { useState } from "react";
import NavMenu from "@/components/nav/NavMenu";
import { MAIN_NAV, openGroupForPath, type NavNode } from "@/components/nav/nav-tree";

/**
 * Clicking a row INSIDE a section must not collapse that section.
 *
 * The route effect reopens the section holding the current page, so a child
 * click that also collapsed would shut the section and immediately reopen it --
 * a visible flicker on every Manage navigation. Only a standalone top-level row
 * collapses the open section.
 */
function Harness({ onStandaloneClick }: { onStandaloneClick: () => void }) {
  const location = useLocation();
  const [openKey, setOpenKey] = useState<string | null>(() => openGroupForPath(MAIN_NAV, "/manage/memories"));
  const routeOpen = openGroupForPath(MAIN_NAV, location.pathname);
  const collapse = () => setOpenKey(null);

  const onNavigate = (
    _event: React.MouseEvent<HTMLAnchorElement>,
    node: NavNode,
  ) => {
    const topLevel = MAIN_NAV.some((candidate) => candidate.key === node.key);
    if (topLevel && !node.children) collapse();
  };

  return (
    <>
      <span data-testid="open-key">{openKey ?? "none"}</span>
      <span data-testid="route-open">{routeOpen ?? "none"}</span>
      <button onClick={onStandaloneClick}>noop</button>
      <NavMenu
        tree={MAIN_NAV}
        pathname={location.pathname}
        openKey={openKey}
        onToggle={(key) => setOpenKey((prev) => (prev === key ? null : key))}
        onNavigate={onNavigate}
      />
    </>
  );
}

describe("sidebar section stability", () => {
  it("keeps Manage open when one of its own rows is clicked", () => {
    render(
      <MemoryRouter initialEntries={["/manage/memories"]}>
        <Routes>
          <Route path="*" element={<Harness onStandaloneClick={vi.fn()} />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByTestId("open-key")).toHaveTextContent("manage");

    // Contacts is a child of Manage. Clicking it must leave Manage open.
    fireEvent.click(screen.getByRole("link", { name: /Contacts/ }));

    expect(screen.getByTestId("open-key")).toHaveTextContent("manage");
  });

  it("still collapses when a standalone top-level row is clicked", () => {
    render(
      <MemoryRouter initialEntries={["/manage/memories"]}>
        <Routes>
          <Route path="*" element={<Harness onStandaloneClick={vi.fn()} />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByTestId("open-key")).toHaveTextContent("manage");

    fireEvent.click(screen.getByRole("link", { name: /Dashboard/ }));

    expect(screen.getByTestId("open-key")).toHaveTextContent("none");
  });
});
