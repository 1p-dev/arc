/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate, useNavigationType } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PageFilterInput } from "@/components/shell/PageFilterInput";
import { SHELL_SEARCH_MIN_PX, ShellSearch } from "@/components/shell/ShellSearch";
import { SearchQueryInput } from "@/components/shell/ShellSearchField";
import { pageFilterFor } from "@/components/shell/header-search-pages";
import { setPanelsOpen } from "@/lib/panels-open-store";
import {
  isSearchShortcut,
  SEARCH_QUERY_SETTLE_MS,
  searchLauncherTarget,
  searchScopePlaceholder,
  shellSearchShortcutLabel,
  useShellSearch,
  type ShellSearchModel,
} from "@/components/shell/useShellSearch";

/**
 * The shell's search after B6 (private-repo/1p/plans/ui-shell/, rulings 4 and 8, B5 to B7,
 * B32): the launcher pill on the new-chat page only and exactly the mock's,
 * /search's own input in the page (?q= with replace, the glow, the caret on
 * arrival), the live-filter input writing the shared context, the
 * clear-on-leave across groups that stays in the always-mounted hook, and
 * Ctrl K: the pill or /search's input when on screen, /search otherwise.
 */
const context = vi.hoisted(() => ({ query: "", setQuery: vi.fn() }));

vi.mock("@/contexts/HeaderSearchContext", () => ({
  useHeaderSearch: () => ({ query: context.query, setQuery: context.setQuery }),
}));

let model: ShellSearchModel | null = null;
let probe = { pathname: "", search: "", navigationType: "" };
let go: ((to: string) => void) | null = null;

function Probe() {
  const location = useLocation();
  const navigationType = useNavigationType();
  go = useNavigate();
  probe = { pathname: location.pathname, search: location.search, navigationType };
  return null;
}

/** Stands in for the routed page: /search's own input, a filter page's header input. */
function Page() {
  const { pathname } = useLocation();
  const filter = pageFilterFor(pathname);
  if (pathname === "/search") return <SearchQueryInput />;
  return filter ? <PageFilterInput placeholder={filter.placeholder} /> : null;
}

function Shell({ page }: { page: boolean }) {
  const current = useShellSearch();
  model = current;
  return (
    <>
      <ShellSearch model={current} />
      {page ? <Page /> : null}
      <textarea aria-label="composer" />
      <Probe />
    </>
  );
}

function mount(path: string, { page = true }: { page?: boolean } = {}) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="*" element={<Shell page={page} />} />
      </Routes>
    </MemoryRouter>,
  );
}

function pill(): HTMLButtonElement {
  return screen.getByRole("button", { name: "Search everything…" }) as HTMLButtonElement;
}

function navigateTo(path: string) {
  act(() => { go?.(path); });
}

function pressSearchKey(target: Document | Element = document, init: KeyboardEventInit = { ctrlKey: true }) {
  fireEvent.keyDown(target, { key: "k", ...init });
}

beforeEach(() => {
  context.query = "";
  context.setQuery.mockReset();
  context.setQuery.mockImplementation((q: string) => { context.query = q; });
  model = null;
  go = null;
});

afterEach(() => {
  vi.restoreAllMocks();
  act(() => setPanelsOpen(false));
});

describe("the launcher pill", () => {
  it("is on the new-chat page", () => {
    mount("/");
    expect(model?.showPill).toBe(true);
    expect(document.querySelectorAll("[data-shell-search]")).toHaveLength(1);
    expect(pill()).toHaveAttribute("title", "Search chats, agents, sessions and files");
  });

  it.each(["/chat/abc", "/search", "/agents", "/jobs/123", "/admin/usage"])("is nowhere else: %s", (path) => {
    mount(path);
    expect(model?.showPill).toBe(false);
    expect(document.querySelector("[data-shell-search]")).toBeNull();
    expect(screen.queryByRole("button", { name: "Search everything…" })).toBeNull();
  });

  it("goes when the operator leaves the new-chat page, and comes back with it", () => {
    mount("/");
    navigateTo("/chat/1");
    expect(document.querySelector("[data-shell-search]")).toBeNull();
    navigateTo("/");
    expect(pill()).toBeInTheDocument();
  });

  it("is not there while tabs are open beside the chat, and Ctrl K still opens /search", () => {
    mount("/");
    act(() => setPanelsOpen(true));
    expect(model?.showPill).toBe(false);
    expect(document.querySelector("[data-shell-search]")).toBeNull();
    pressSearchKey();
    expect(probe.pathname).toBe("/search");
    act(() => setPanelsOpen(false));
    navigateTo("/");
    expect(pill()).toBeInTheDocument();
  });

  it("opens the whole search, as its words say", () => {
    mount("/");
    fireEvent.click(pill());
    expect(probe.pathname).toBe("/search");
    expect(probe.search).toBe("");
  });

  it("is a launcher, not an input, with no second control beside it", () => {
    mount("/");
    expect(document.querySelector("[data-shell-search] input")).toBeNull();
    expect(screen.getAllByRole("button")).toHaveLength(1);
  });

  it("wears the mock's .search-pill on the floating row's surface: 12px and 8px in, a 9px gap, muted, floating on hover", () => {
    mount("/");
    const classes = pill().className.split(/\s+/);
    for (const cls of [
      "shell-float", "hover:shadow-floating",
      "pl-3", "pr-2", "gap-[9px]", "text-muted-foreground", "items-center", "text-left",
    ]) {
      expect(classes).toContain(cls);
    }
    expect(pill().className).not.toMatch(/backdrop|opacity|bg-card\/|topbar-frost/);
    const glyph = pill().querySelector("svg");
    expect(glyph).toHaveClass("h-4", "w-4");
    expect(glyph).toHaveAttribute("stroke-width", "1.75");
    const words = screen.getByText("Search everything…");
    expect(words).toHaveClass("text-xs", "truncate", "flex-1", "min-w-0");
  });
});

describe("the pill's room", () => {
  const realObserver = globalThis.ResizeObserver;
  let resized: (() => void) | null = null;

  /** Lays the track out this wide; null is `display: none`, which has no box. */
  function layTrackOut(width: number | null) {
    const track = document.querySelector<HTMLElement>("[data-shell-search]")!;
    track.getClientRects = () => (width === null ? [] : [{}]) as unknown as DOMRectList;
    track.getBoundingClientRect = () => ({ width: width ?? 0 }) as DOMRect;
    act(() => resized?.());
  }

  beforeEach(() => {
    globalThis.ResizeObserver = class {
      constructor(callback: ResizeObserverCallback) {
        resized = () => callback([], this as unknown as ResizeObserver);
      }
      observe() {}
      unobserve() {}
      disconnect() {
        resized = null;
      }
    } as unknown as typeof ResizeObserver;
  });
  afterEach(() => {
    globalThis.ResizeObserver = realObserver;
  });

  it("gives way to the corner's button under its least width, down to no room at all, and comes back", () => {
    mount("/");
    layTrackOut(SHELL_SEARCH_MIN_PX);
    expect(model?.pillFits).toBe(true);
    expect(pill()).toBeInTheDocument();
    for (const width of [SHELL_SEARCH_MIN_PX - 1, 0]) {
      layTrackOut(width);
      expect(model?.pillFits, String(width)).toBe(false);
      expect(document.querySelector("[data-shell-search] button")).toBeNull();
    }
    layTrackOut(SHELL_SEARCH_MIN_PX);
    expect(pill()).toBeInTheDocument();
  });

  it("does not take a track that is not laid out for one without room", () => {
    mount("/");
    layTrackOut(null);
    expect(model?.pillFits).toBe(true);
  });

  it("forgets the last verdict when the page goes, and Ctrl K opens search while the pill is away", () => {
    mount("/");
    layTrackOut(0);
    pressSearchKey();
    expect(probe.pathname).toBe("/search");
    expect(model?.pillFits).toBe(true);
  });
});

describe("/search's own input", () => {
  it("writes ?q= with replace once typing pauses, so Back does not step through keystrokes", () => {
    vi.useFakeTimers();
    try {
      mount("/search");
      const input = screen.getByRole("searchbox");
      expect(input).toHaveAttribute("enterkeyhint", "search");
      fireEvent.change(input, { target: { value: "hi" } });
      expect(input).toHaveValue("hi");
      expect(probe.search).toBe("");
      act(() => { vi.advanceTimersByTime(SEARCH_QUERY_SETTLE_MS); });
      expect(probe.search).toBe("?q=hi");
      expect(probe.navigationType).toBe("REPLACE");
      expect(context.setQuery).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("puts a quick run of keys in the URL once, after the last of them (Frank: he could not type)", () => {
    // The page reads its query from ?q=, so every write re-renders the whole
    // results page and starts a search; written per key, typing stalled.
    vi.useFakeTimers();
    try {
      mount("/search");
      const input = screen.getByRole("searchbox");
      const searches: string[] = [];
      for (const typed of ["r", "re", "ref", "refu", "refun", "refund"]) {
        fireEvent.change(input, { target: { value: typed } });
        act(() => { vi.advanceTimersByTime(SEARCH_QUERY_SETTLE_MS - 50); });
        if (probe.search) searches.push(probe.search);
      }
      expect(searches).toEqual([]);
      expect(input).toHaveValue("refund");
      act(() => { vi.advanceTimersByTime(50); });
      expect(probe.search).toBe("?q=refund");
    } finally {
      vi.useRealTimers();
    }
  });

  it("searches at once on Enter rather than after the pause", () => {
    vi.useFakeTimers();
    try {
      mount("/search");
      const input = screen.getByRole("searchbox");
      fireEvent.change(input, { target: { value: "now" } });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(probe.search).toBe("?q=now");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps what was typed after its own write, when the URL catches up with that write", () => {
    vi.useFakeTimers();
    try {
      mount("/search");
      const input = screen.getByRole("searchbox");
      fireEvent.change(input, { target: { value: "ab" } });
      act(() => { vi.advanceTimersByTime(SEARCH_QUERY_SETTLE_MS); });
      expect(probe.search).toBe("?q=ab");
      fireEvent.change(input, { target: { value: "abc" } });
      // A re-render while "abc" waits must not put "ab" back in the box.
      navigateTo("/search?q=ab&scope=jobs");
      expect(input).toHaveValue("abc");
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops a waiting write when the URL moves under it, so Back is not undone", () => {
    vi.useFakeTimers();
    try {
      mount("/search?q=old");
      const input = screen.getByRole("searchbox");
      fireEvent.change(input, { target: { value: "olde" } });
      navigateTo("/search?q=elsewhere");
      expect(input).toHaveValue("elsewhere");
      act(() => { vi.advanceTimersByTime(SEARCH_QUERY_SETTLE_MS * 2); });
      expect(probe.search).toBe("?q=elsewhere");
    } finally {
      vi.useRealTimers();
    }
  });

  it("deletes the key when the box is emptied, keeping the scope", () => {
    vi.useFakeTimers();
    try {
      mount("/search?q=hi&scope=jobs");
      fireEvent.change(screen.getByRole("searchbox"), { target: { value: "" } });
      act(() => { vi.advanceTimersByTime(SEARCH_QUERY_SETTLE_MS); });
      expect(probe.search).toBe("?scope=jobs");
    } finally {
      vi.useRealTimers();
    }
  });

  it("follows the URL when it changes under the input", () => {
    mount("/search?q=abc");
    expect(screen.getByRole("searchbox")).toHaveValue("abc");
    navigateTo("/search?q=zzz");
    expect(screen.getByRole("searchbox")).toHaveValue("zzz");
  });

  it("takes the caret on arrival, with no glow ring (the neutral accent turned it into a dark smudge)", () => {
    mount("/");
    navigateTo("/search");
    const input = screen.getByRole("searchbox");
    expect(document.activeElement).toBe(input);
    expect(input.closest(".search-border-glow")).toBeNull();
  });

  it("keeps the caret where it is when a scope tab replaces the URL", () => {
    mount("/search?q=x");
    const input = screen.getByRole("searchbox");
    act(() => input.blur());
    navigateTo("/search?q=x&scope=files");
    expect(document.activeElement).not.toBe(input);
    expect(screen.getByRole("searchbox")).toBe(input);
  });

  it("blurs on Enter, since the results are already live", () => {
    mount("/search");
    const input = screen.getByRole("searchbox");
    act(() => input.focus());
    fireEvent.keyDown(input, { key: "Enter" });
    expect(document.activeElement).not.toBe(input);
  });

  it.each([
    ["", "Search everything..."],
    ["jobs", "Search jobs..."],
    ["sessions", "Search chats..."],
    ["files", "Search files..."],
  ])("says the scope's words: %j", (scope, expected) => {
    expect(searchScopePlaceholder(scope)).toBe(expected);
    mount(scope ? `/search?scope=${scope}` : "/search");
    expect(screen.getByRole("searchbox", { name: expected })).toHaveAttribute("placeholder", expected);
  });

  it("is the pill's look with an input in it", () => {
    mount("/search");
    const field = screen.getByRole("searchbox").closest("label")!;
    for (const cls of ["shell-float", "text-xs", "w-full"]) {
      expect(field).toHaveClass(cls);
    }
  });
});

describe("the live-filter input", () => {
  it("writes the shared context as it is typed, with no debounce and no ?q=", () => {
    mount("/agents");
    const input = screen.getByRole("textbox", { name: "Search Agents..." });
    fireEvent.change(input, { target: { value: "fo" } });
    expect(context.setQuery).toHaveBeenCalledWith("fo");
    expect(probe.search).toBe("");
    expect(input).toHaveAttribute("type", "text");
  });

  it("shows the context's query", () => {
    context.query = "report";
    mount("/manage/contacts");
    expect(screen.getByRole("textbox", { name: "Search Contacts..." })).toHaveValue("report");
  });
});

describe("clearing on leave", () => {
  it("clears the context when leaving a filterable page for another group", () => {
    context.query = "x";
    mount("/agents");
    navigateTo("/manage/contacts");
    expect(context.setQuery).toHaveBeenCalledWith("");
  });

  it("clears it when leaving for a page with no filter at all", () => {
    context.query = "x";
    mount("/manage/memories");
    navigateTo("/chat/1");
    expect(context.setQuery).toHaveBeenCalledWith("");
  });

  it("keeps the query between the tabs of one list", () => {
    context.query = "x";
    mount("/jobs");
    navigateTo("/jobs/view/active");
    expect(context.setQuery).not.toHaveBeenCalledWith("");
    expect(screen.getByRole("textbox", { name: "Search Jobs..." })).toHaveValue("x");
  });

  it("keeps it through the workspace list's views, which are one list", () => {
    context.query = "x";
    mount("/workspaces");
    navigateTo("/workspaces/manual");
    expect(context.setQuery).not.toHaveBeenCalledWith("");
  });

  it("clears nothing on arriving at a filterable page", () => {
    context.query = "kept";
    mount("/");
    navigateTo("/agents");
    expect(context.setQuery).not.toHaveBeenCalled();
  });

  it("runs with no page input mounted at all, since the hook is the shell's", () => {
    context.query = "x";
    mount("/agents", { page: false });
    navigateTo("/manage/contacts");
    expect(context.setQuery).toHaveBeenCalledWith("");
  });
});

describe("Ctrl K", () => {
  it("focuses the pill on the new-chat page", () => {
    mount("/");
    pressSearchKey();
    expect(document.activeElement).toBe(pill());
    expect(probe.pathname).toBe("/");
  });

  it("focuses and selects /search's input there", () => {
    mount("/search?q=hello");
    const input = screen.getByRole("searchbox") as HTMLInputElement;
    act(() => input.blur());
    pressSearchKey();
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe("hello".length);
  });

  it("takes Cmd K as well", () => {
    mount("/");
    pressSearchKey(document, { metaKey: true });
    expect(document.activeElement).toBe(pill());
  });

  it("opens the chats scope from a chat, which has no pill", () => {
    mount("/chat/abc");
    pressSearchKey();
    expect(probe.pathname).toBe("/search");
    expect(probe.search).toBe("?scope=sessions");
  });

  it("opens /search from a filter page rather than focusing the page's filter", () => {
    mount("/agents");
    pressSearchKey();
    expect(probe.pathname).toBe("/search");
    expect(probe.search).toBe("");
  });

  it("stays put on /search when its input is not mounted, so the query is kept", () => {
    mount("/search?q=keep", { page: false });
    pressSearchKey();
    expect(probe.pathname).toBe("/search");
    expect(probe.search).toBe("?q=keep");
  });

  it("leaves the key to another editable element, the page's filter included", () => {
    mount("/");
    pressSearchKey(screen.getByLabelText("composer"));
    expect(probe.pathname).toBe("/");
    navigateTo("/agents");
    pressSearchKey(screen.getByRole("textbox", { name: "Search Agents..." }));
    expect(probe.pathname).toBe("/agents");
  });

  it("respects a handler that already claimed the key", () => {
    mount("/chat/abc");
    const event = new KeyboardEvent("keydown", { key: "k", ctrlKey: true, cancelable: true, bubbles: true });
    event.preventDefault();
    act(() => { document.dispatchEvent(event); });
    expect(probe.pathname).toBe("/chat/abc");
  });

  it("ignores the key with another modifier, or without one", () => {
    expect(isSearchShortcut(new KeyboardEvent("keydown", { key: "k" }))).toBe(false);
    expect(isSearchShortcut(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, shiftKey: true }))).toBe(false);
    expect(isSearchShortcut(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, altKey: true }))).toBe(false);
    expect(isSearchShortcut(new KeyboardEvent("keydown", { key: "K", ctrlKey: true }))).toBe(true);
    expect(isSearchShortcut(new KeyboardEvent("keydown", { key: "j", ctrlKey: true }))).toBe(false);
  });

  it("stops listening once the shell unmounts", () => {
    const { unmount } = mount("/chat/abc");
    unmount();
    pressSearchKey();
    expect(probe.pathname).toBe("/chat/abc");
  });

  it("falls back by the sidebar icon's rule", () => {
    expect(searchLauncherTarget("/")).toBe("/search?scope=sessions");
    expect(searchLauncherTarget("/chat/1")).toBe("/search?scope=sessions");
    expect(searchLauncherTarget("/jobs/1")).toBe("/search");
  });
});

describe("the hint", () => {
  it("names the platform's modifier", () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    expect(shellSearchShortcutLabel()).toBe("⌘K");
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    expect(shellSearchShortcutLabel()).toBe("Ctrl K");
  });

  it("is on the pill as a hint, not a control, in the mock's keycap", () => {
    mount("/");
    const hint = pill().querySelector("kbd");
    expect(hint).not.toBeNull();
    expect(hint).toHaveAttribute("aria-hidden", "true");
    expect(hint?.textContent).toBe("Ctrl K");
    // kbd { font: 500 11px/1; color: muted; border: 1px solid hair; border-radius: 5px; padding: 3px 5px; background: page }
    for (const cls of [
      "text-[11px]", "font-medium", "leading-none", "text-muted-foreground", "border", "border-input",
      "rounded-[5px]", "px-[5px]", "py-[3px]", "bg-background", "shrink-0",
    ]) {
      expect(hint).toHaveClass(cls);
    }
  });
});

describe("the pill's geometry and paint", () => {
  it("is sized off the page column and the corner", () => {
    mount("/");
    const track = document.querySelector("[data-shell-search]") as HTMLElement;
    expect(track.className).toContain("shell-search-track");
    const css = readFileSync("src/index.css", "utf8");
    // --shell-corner-w already counts the corner's 12px inset, so only the
    // 12px gap a side is left to take: the mock's 48px is inset plus gap.
    expect(css).toMatch(/\.shell-search-track \{\s*width: min\(440px, calc\(100% - 2 \* var\(--shell-corner-w, 0px\) - 24px\)\);/);
    expect(pill()).toHaveClass("pointer-events-auto", "w-full");
  });

  it("has the inset square backing for ClearType and the shadow tiers as Tailwind utilities", () => {
    const css = readFileSync("src/index.css", "utf8");
    const rule = css.match(/\.shell-backed::before \{([^}]*)\}/);
    expect(rule).not.toBeNull();
    expect(rule![1]).toContain("background-color: inherit");
    expect(rule![1]).toContain("z-index: -1");
    expect(css).toMatch(/\.shell-backed \{\s*isolation: isolate;/);
    // The floating row's one surface (B34): h-8, a full radius with the
    // regular squircle edges (operator, 2026-10-16), opaque card on the raised
    // tier, isolated for the same square backing, in the components layer so
    // a control's own utilities still win.
    const layer = css.slice(css.indexOf(".shell-float {") - 400, css.indexOf(".shell-float {"));
    expect(layer).toContain("@layer components {");
    expect(css).toMatch(/\.shell-float \{\s*@apply relative isolate h-8 rounded-full bg-card shadow-raised;\s*\}/);
    const floatBacking = css.match(/\.shell-float::before \{([^}]*)\}/);
    expect(floatBacking).not.toBeNull();
    for (const decl of ["inset: 10px", "z-index: -1", "background-color: inherit", "pointer-events: none"]) {
      expect(floatBacking![1]).toContain(decl);
    }
    const tailwind = readFileSync("tailwind.config.ts", "utf8");
    expect(tailwind).toMatch(/boxShadow: \{[^}]*raised: "var\(--shadow-raised\)"/);
    expect(tailwind).toMatch(/boxShadow: \{[^}]*floating: "var\(--shadow-floating\)"/);
  });

  it("is mounted in Layout's page column, off a zero-height row", () => {
    const layout = readFileSync("src/components/Layout.tsx", "utf8");
    expect(layout).toContain("<ShellSearch model={shellSearch} />");
    expect(layout).not.toContain("onCollapsedChange");
    expect(layout).toMatch(/data-shell-search-layer\s+className="pointer-events-none relative z-30 hidden h-0 shrink-0 lg:block"/);
    // 10px down, the floating row's top inset (B34).
    expect(layout).toMatch(/<div className="absolute inset-x-0 top-2\.5">\s*<ShellSearch model=\{shellSearch\} \/>/);
    // The bar's pill, its overflow guard and the admin box are gone (B5).
    expect(layout).not.toContain("topbar-frost cursor");
    expect(layout).not.toContain("Search admin");
    expect(layout).not.toContain("searchAdminPages");
    expect(layout).not.toContain("SEARCH_MIN_PX");
  });

  it("puts /search's input in the page, above the result branches, so a keystroke never remounts it", () => {
    const page = readFileSync("src/pages/Search.tsx", "utf8");
    const head = page.slice(page.indexOf("export default function SearchPage"), page.indexOf("function ResolvedSearchPage"));
    expect(head).toContain("<SearchQueryInput");
    expect(head.indexOf("<SearchQueryInput")).toBeLessThan(head.indexOf("<ResolvedSearchPage />"));
    expect(head).toContain("px-[var(--page-gutter)]");
  });
});
