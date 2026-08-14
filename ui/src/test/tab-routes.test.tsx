/** @vitest-environment jsdom */

// A tab is a place: it needs a URL you can link, reload and reach with Back.
// These pages previously held their tab in useState (no URL at all) or in a
// query string written with replace (a URL, but no history).

import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { describe, expect, it } from "vitest";

import { tabRoutePath, useTabRoute } from "@/lib/tab-routes";

type Tab = "projects" | "agents" | "flowsJobs";
const TABS: readonly Tab[] = ["projects", "agents", "flowsJobs"];
const SLUGS: Partial<Record<Tab, string>> = { flowsJobs: "flows-jobs" };

function Harness() {
  const { tab, setTab } = useTabRoute<Tab>({
    basePath: "/admin/backups",
    tabs: TABS,
    defaultTab: "projects",
    slugs: SLUGS,
  });
  const location = useLocation();
  return (
    <>
      <output data-testid="tab">{tab}</output>
      <output data-testid="path">{location.pathname}</output>
      <output data-testid="search">{location.search}</output>
      {TABS.map((t) => (
        <button key={t} type="button" onClick={() => setTab(t)}>{t}</button>
      ))}
    </>
  );
}

function renderAt(entry: string) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/admin/backups" element={<Harness />} />
        <Route path="/admin/backups/:tab" element={<Harness />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("useTabRoute", () => {
  it("puts the default tab at the bare path and the rest on their own", () => {
    expect(tabRoutePath("/admin/backups", "projects", "projects", SLUGS)).toBe("/admin/backups");
    expect(tabRoutePath("/admin/backups", "projects", "agents", SLUGS)).toBe("/admin/backups/agents");
    // camelCase keys would make an ugly URL, so a slug overrides the segment.
    expect(tabRoutePath("/admin/backups", "projects", "flowsJobs", SLUGS))
      .toBe("/admin/backups/flows-jobs");
  });

  it("reads the tab from the path and navigates on select", () => {
    renderAt("/admin/backups/flows-jobs");
    expect(screen.getByTestId("tab")).toHaveTextContent("flowsJobs");

    fireEvent.click(screen.getByRole("button", { name: "agents" }));
    expect(screen.getByTestId("path")).toHaveTextContent("/admin/backups/agents");
    expect(screen.getByTestId("tab")).toHaveTextContent("agents");

    // Back to the default lands on the bare path, not /admin/backups/projects.
    fireEvent.click(screen.getByRole("button", { name: "projects" }));
    expect(screen.getByTestId("path")).toHaveTextContent("/admin/backups");
    expect(screen.getByTestId("tab")).toHaveTextContent("projects");
  });

  it("falls back to the default for an unknown segment", () => {
    renderAt("/admin/backups/not-a-tab");
    expect(screen.getByTestId("tab")).toHaveTextContent("projects");
  });

  it("carries the page's query across a tab change", () => {
    // scope and search belong to the page, not to the tab.
    renderAt("/admin/backups?scope=all");
    fireEvent.click(screen.getByRole("button", { name: "agents" }));
    expect(screen.getByTestId("path")).toHaveTextContent("/admin/backups/agents");
    expect(screen.getByTestId("search")).toHaveTextContent("scope=all");
  });
});
