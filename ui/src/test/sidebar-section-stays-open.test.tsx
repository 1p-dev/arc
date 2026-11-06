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
function Harness({
  onStandaloneClick,
  initialPath = "/manage/memories",
}: {
  onStandaloneClick: () => void;
  initialPath?: string;
}) {
  const location = useLocation();
  const [openKey, setOpenKey] = useState<string | null>(() => openGroupForPath(MAIN_NAV, initialPath));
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

    // Dashboard is a section now (private-repo/1p/plans/ui-shell/ B65), so New chat is the
    // one standalone top-level row left.
    fireEvent.click(screen.getByRole("link", { name: /^New chat/ }));

    expect(screen.getByTestId("open-key")).toHaveTextContent("none");
  });

  it("does not collapse when the Dashboard row itself is clicked, because it is a section", () => {
    render(
      <MemoryRouter initialEntries={["/jobs"]}>
        <Routes>
          <Route path="*" element={<Harness onStandaloneClick={vi.fn()} initialPath="/jobs" />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByTestId("open-key")).toHaveTextContent("dashboard");
    fireEvent.click(screen.getByRole("link", { name: /^Dashboard/ }));
    expect(screen.getByTestId("open-key")).toHaveTextContent("dashboard");
    expect(screen.getByTestId("route-open")).toHaveTextContent("dashboard");
  });

  it("keeps Dashboard open when Jobs or Active Agents is clicked", () => {
    render(
      <MemoryRouter initialEntries={["/jobs"]}>
        <Routes>
          <Route path="*" element={<Harness onStandaloneClick={vi.fn()} initialPath="/jobs" />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByTestId("open-key")).toHaveTextContent("dashboard");

    fireEvent.click(screen.getByRole("link", { name: /^Jobs/ }));
    expect(screen.getByTestId("open-key")).toHaveTextContent("dashboard");

    fireEvent.click(screen.getByRole("link", { name: /^Active Agents/ }));
    expect(screen.getByTestId("open-key")).toHaveTextContent("dashboard");
    expect(screen.getByTestId("route-open")).toHaveTextContent("dashboard");
  });
});
