/** @vitest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react";
import { Users } from "lucide-react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { describe, expect, it } from "vitest";
import PageShell from "@/components/PageShell";
import { PageHeader } from "@/components/PageHeader";
import { HEADER_SEARCH_PAGES } from "@/components/shell/header-search-pages";
import { HeaderSearchProvider, useHeaderSearch } from "@/contexts/HeaderSearchContext";

/**
 * The live-filter pages' input (private-repo/1p/plans/ui-shell/, B6): the page shell draws
 * it in the page header row of every route in the filter table, from the one
 * shared component and with the table's placeholder, with no per-page code;
 * nowhere else; and not where the page has a box of its own.
 */
const NAMES = ["Atlas", "Beacon", "Comet"];

/** A page as the filter pages are written: PageShell, PageHeader, a list filtered from the context. */
function FilterPage({ headerAs }: { headerAs: "prop" | "child" }) {
  const { query } = useHeaderSearch();
  const header = <PageHeader icon={Users} title="Things" actions={<button type="button">New thing</button>} />;
  const list = (
    <ul aria-label="things">
      {NAMES.filter((name) => name.toLowerCase().includes(query.toLowerCase())).map((name) => <li key={name}>{name}</li>)}
    </ul>
  );
  return headerAs === "prop"
    ? <PageShell pageHeader={header}>{list}</PageShell>
    : <PageShell>{header}{list}</PageShell>;
}

function mount(path: string, headerAs: "prop" | "child" = "prop") {
  return render(
    <HeaderSearchProvider>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="*" element={<FilterPage headerAs={headerAs} />} />
        </Routes>
      </MemoryRouter>
    </HeaderSearchProvider>,
  );
}

function filterInputs() {
  return document.querySelectorAll<HTMLInputElement>("[data-page-filter-input]");
}

/** One concrete path per table row, with whether the shell draws the box there. */
const ROWS: Array<[path: string, placeholder: string, drawn: boolean]> = [
  ["/jobs", "Search Jobs...", true],
  ["/manage/flows/runs", "Search Flows...", true],
  ["/manage/flows/providers", "Search Flows...", false],
  ["/agents", "Search Agents...", true],
  ["/admin/skills", "Search Skills...", true],
  ["/admin/fold", "Search Fold Community...", true],
  ["/admin/webhooks", "Search Webhooks...", true],
  ["/admin/api-keys/mcp", "Search API keys...", true],
  ["/admin/vault", "Search Vault...", true],
  ["/activity", "Search Messages...", true],
  ["/workspaces/ws-1", "Search Files... (* and ? wildcards)", false],
  ["/workspaces", "Search Workspaces...", true],
  ["/manage/memories", "Search Memories...", true],
  ["/manage/contacts", "Search Contacts...", true],
  ["/admin/agent-sharing/people", "Search People & Agents...", true],
  ["/cron", "Search Scheduled...", true],
];

describe("the page shell's filter input", () => {
  it("covers every row of the filter table", () => {
    expect(ROWS).toHaveLength(HEADER_SEARCH_PAGES.length);
    for (const [path] of ROWS) {
      expect(HEADER_SEARCH_PAGES.filter((page) => page.match(path))).toHaveLength(1);
    }
  });

  it.each(ROWS.filter(([, , drawn]) => drawn))("is drawn once on %s, saying %s", (path, placeholder) => {
    mount(path);
    expect(filterInputs()).toHaveLength(1);
    expect(screen.getByRole("textbox", { name: placeholder })).toHaveAttribute("placeholder", placeholder);
  });

  it.each(ROWS.filter(([, , drawn]) => !drawn))("is not drawn on %s, whose page has its own box", (path) => {
    mount(path);
    expect(filterInputs()).toHaveLength(0);
  });

  it.each(["/", "/chat/abc", "/search", "/settings", "/jobs/123", "/agents/main", "/admin/usage"])(
    "is not drawn on %s",
    (path) => {
      mount(path);
      expect(filterInputs()).toHaveLength(0);
      expect(screen.queryByRole("textbox")).toBeNull();
      // The header's own actions are untouched.
      expect(screen.getByRole("button", { name: "New thing" })).toBeInTheDocument();
    },
  );

  it.each(["prop", "child"] as const)("sits in the header row, before the actions, with the header passed as a %s", (headerAs) => {
    mount("/agents", headerAs);
    const input = screen.getByRole("textbox", { name: "Search Agents..." });
    const heading = screen.getByRole("heading", { name: "Things" });
    const action = screen.getByRole("button", { name: "New thing" });
    expect(input.closest("label")?.parentElement).toBe(action.parentElement);
    expect(heading.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(input.compareDocumentPosition(action) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("filters the page's list as it is typed", () => {
    mount("/agents");
    const list = screen.getByRole("list", { name: "things" });
    expect(list.children).toHaveLength(3);
    fireEvent.change(screen.getByRole("textbox", { name: "Search Agents..." }), { target: { value: "be" } });
    expect(list.children).toHaveLength(1);
    expect(list).toHaveTextContent("Beacon");
    fireEvent.change(screen.getByRole("textbox", { name: "Search Agents..." }), { target: { value: "" } });
    expect(list.children).toHaveLength(3);
  });

  it("wears the launcher pill's look: the floating row's surface (h-8, opaque on the raised tier), text-xs", () => {
    mount("/agents");
    const field = screen.getByRole("textbox", { name: "Search Agents..." }).closest("label")!;
    for (const cls of ["shell-float", "text-xs", "pl-3", "pr-2", "gap-[9px]"]) {
      expect(field).toHaveClass(cls);
    }
    expect(field.className).not.toMatch(/backdrop|opacity|bg-card\//);
    expect(field).not.toHaveClass("search-border-glow");
    expect(screen.getByRole("textbox", { name: "Search Agents..." })).toHaveAttribute("type", "text");
  });

  it("blurs on Enter", () => {
    mount("/agents");
    const input = screen.getByRole("textbox", { name: "Search Agents..." });
    input.focus();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(document.activeElement).not.toBe(input);
  });

  it("leaves a PageHeader outside a router as it was", () => {
    render(<PageHeader icon={Users} title="Loose" />);
    expect(screen.getByRole("heading", { name: "Loose" })).toBeInTheDocument();
    expect(filterInputs()).toHaveLength(0);
  });

  it("adds no empty actions row where there is neither a filter nor an action", () => {
    const { container } = render(
      <MemoryRouter initialEntries={["/settings"]}>
        <PageHeader icon={Users} title="Bare" />
      </MemoryRouter>,
    );
    const row = container.firstElementChild!;
    expect(row.children).toHaveLength(1);
  });
});
