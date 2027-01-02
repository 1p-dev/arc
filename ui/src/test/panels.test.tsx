import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
// The panes draw a tab's content with their own data; the band is what these test.
vi.mock("@/components/right-panel/FlowdownPane", () => ({ default: () => null }));
const filePaneProps = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock("@/components/right-panel/FilePreviewPane", () => ({
  default: (props: { target: { path: string } } & Record<string, unknown>) => {
    filePaneProps.push(props);
    return <div data-testid="file-pane">{props.target.path}</div>;
  },
}));
const urlPaneProps = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock("@/components/right-panel/UrlPreviewPane", () => ({
  default: (props: Record<string, unknown>) => {
    urlPaneProps.push(props);
    // The frame a hosted page posts its location from.
    return <iframe title="page" />;
  },
}));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({ httpBaseUrl: "https://gateway.test" }) }));
vi.mock("@/components/team-view/TeamTabBody", () => ({ TeamTabBody: ({ teamId }: { teamId: string }) => <div data-testid="team-tab">{teamId}</div> }));
vi.mock("@/components/panels/TodoTabBody", () => ({ TodoTabBody: ({ list }: { list?: string }) => <div data-testid="todo-tab">{list ?? "the unnamed list"}</div> }));
const pageTabMounts = vi.hoisted(() => ({ count: 0 }));
vi.mock("@/components/panels/PageTabBody", async () => {
  const react = await vi.importActual<typeof import("react")>("react");
  return {
    PageTabBody: ({ tab }: { tab: { source: { pageId?: string } } }) => {
      react.useEffect(() => {
        pageTabMounts.count += 1;
      }, []);
      return <div data-testid="page-tab">{tab.source.pageId}</div>;
    },
  };
});
vi.mock("@/components/right-panel/ForgePane", () => ({ default: () => null }));
vi.mock("@/components/right-panel/ProviderApprovalPane", () => ({ default: () => null }));
const explorerNavigateTo = vi.hoisted(() => vi.fn());
vi.mock("@/components/workspace/WorkspaceExplorer", async () => {
  const react = await vi.importActual<typeof import("react")>("react");
  return {
    default: react.forwardRef(function Explorer(
      {
        onOpenFile,
        onPathChange,
        initialPath,
      }: { onOpenFile?: (entry: { path: string }) => void; onPathChange?: (path: string) => void; initialPath?: string },
      ref: React.ForwardedRef<{ navigateTo: typeof explorerNavigateTo; fileNeighbours: (path: string) => unknown }>,
    ) {
      react.useImperativeHandle(ref, () => ({
        navigateTo: explorerNavigateTo,
        // Three files in the folder listed, so a file open in the tab has neighbours to step to.
        fileNeighbours: (path: string) => {
          const files = ["docs/a.md", "docs/report.md", "docs/z.md"];
          const index = files.indexOf(path);
          const at = (i: number) => (i >= 0 && i < files.length ? { path: files[i], name: files[i], kind: "file" } : null);
          return { prev: index > 0 ? at(index - 1) : null, next: index >= 0 ? at(index + 1) : null, index, count: files.length };
        },
      }));
      // As the real explorer does: it reports the folder it starts in, then each one it moves to.
      react.useEffect(() => onPathChange?.(initialPath ?? ""), [initialPath, onPathChange]);
      return (
        <>
          <span data-testid="listing-folder">{initialPath ?? ""}</span>
          <button type="button" onClick={() => onOpenFile?.({ path: "docs/report.md" })}>
            the listing
          </button>
          <button type="button" onClick={() => onPathChange?.("docs/2026")}>
            into docs/2026
          </button>
        </>
      );
    }),
  };
});

import PanelHost from "@/components/panels/PanelHost";
import { HOSTED_PAGE_LOCATION_CHANNEL } from "@/lib/hosted-page-location";
import { loadPanels, readPanels, resetPanelsStoreForTest, subscribePanels, watchPanels } from "@/components/panels/panels-store";
import type { PanelsApi } from "@/components/panels/usePanels";
import { discardFileDraft, draftHolder, keepFileDraft } from "@/lib/file-tab-drafts";
import type { PanelsState, PanelTab } from "@/components/panels/types";
import { convertToThreadMessages, mapRawChatMessages } from "@/lib/message-converter";

// private-repo/1p/plans/panels/: the tabs beside the chat. These pin the page's half: what
// the band shows for one tab and for several, that a hidden tab stays mounted,
// that the page follows `panels.changed`, and that what the person did with
// the tabs (`panel-event`) is told to the agent without a row in the chat.

function tab(id: string, title: string): PanelTab {
  // A kind the page does not draw, so the band is tested without the panes' own data.
  return { id, kind: "test-kind", title, source: {}, openedBy: "agent", openedAt: 1 };
}

function api(state: PanelsState, overrides: Partial<PanelsApi> = {}): PanelsApi {
  return {
    state,
    loaded: true,
    activeTab: state.tabs.find((t) => t.id === state.activeTabId) ?? null,
    open: vi.fn(async () => ({ ok: true })),
    focus: vi.fn(),
    close: vi.fn(),
    saveView: vi.fn(),
    fileSaved: vi.fn(),
    ...overrides,
  };
}

describe("the band", () => {
  it("shows a lone tab as a tab with its own close, and the band has no close of its own", () => {
    const panels = api({ tabs: [tab("t1", "Q3 report")], activeTabId: "t1", rev: 1 });
    render(<PanelHost panels={panels} />);
    expect(document.querySelectorAll("[data-tab-header-tabs] [data-panels-tab]")).toHaveLength(1);
    expect(document.querySelector("[data-panels-title]")?.textContent).toBe("Q3 report");
    expect(screen.getByRole("button", { name: "Full screen" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Close this tab/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close Q3 report" }));
    expect(panels.close).toHaveBeenCalledWith("t1");
  });

  it("shows the pages' own tab strip from two tabs, the visible one current, switches on a click and closes on a middle click", () => {
    const panels = api({ tabs: [tab("t1", "Report"), tab("t2", "Site")], activeTabId: "t2", rev: 2 });
    render(<PanelHost panels={panels} />);
    const tabs = [...document.querySelectorAll<HTMLElement>("[data-tab-header-tabs] [data-panels-tab]")];
    // Newest first: "Site" opened after "Report", so it stands at the left (operator, 2026-11-09).
    expect(tabs.map((t) => t.querySelector("button")?.textContent)).toEqual(["Site", "Report"]);
    // The shared ResponsiveTab's underline; the current tab is said by its title button, which takes the focus.
    expect(tabs[0].getAttribute("aria-current")).toBeNull();
    expect(tabs[0].querySelector("button")?.getAttribute("aria-current")).toBe("true");
    expect(document.querySelector("[data-panels-band]")?.getAttribute("role")).toBe("group");
    expect(tabs[0].className).toContain("border-primary");
    fireEvent.click(tabs[1].querySelector("button")!);
    expect(panels.focus).toHaveBeenCalledWith("t1");
    fireEvent(tabs[1], new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    expect(panels.close).toHaveBeenCalledWith("t1");
    // Each tab has its own close: shown on the visible tab, on hover for the others.
    const closeSite = screen.getByRole("button", { name: "Close Site" });
    expect(closeSite.className).not.toContain("opacity-0");
    const closeReport = screen.getByRole("button", { name: "Close Report" });
    expect(closeReport?.className).toContain("opacity-0");
    // Hidden, it takes no press either, so a touch cannot close a tab by surprise (2026-10-13 audit).
    expect(closeReport?.className).toContain("pointer-events-none");
    fireEvent.click(closeReport!);
    expect(panels.close).toHaveBeenLastCalledWith("t1");
    expect(panels.focus).toHaveBeenCalledTimes(1);
    expect(document.querySelector("[data-panels-title]")).toBeNull();
  });

  it("keeps every tab mounted at full size and only invisible when not shown, so a frame never reloads or resizes on a switch", () => {
    const panels = api({ tabs: [tab("t1", "Report"), tab("t2", "Site")], activeTabId: "t2", rev: 2 });
    render(<PanelHost panels={panels} />);
    const first = document.querySelector('[data-panel-tab="t1"]');
    const second = document.querySelector('[data-panel-tab="t2"]');
    // Never display: none (a map left at 0x0 stayed small when its tab came back).
    expect(first?.className).toContain("absolute inset-0");
    expect(first?.className).toContain("invisible");
    expect(first?.className).not.toContain("hidden");
    expect(first?.hasAttribute("inert")).toBe(true);
    expect(second?.className).toContain("absolute inset-0");
    expect(second?.className).not.toContain("invisible");
    expect(second?.hasAttribute("inert")).toBe(false);
  });

  it("keeps the corner's width clear on its right, so the bell never covers the band's controls", () => {
    render(<PanelHost panels={api({ tabs: [tab("t1", "A")], activeTabId: "t1", rev: 1 })} />);
    expect(document.querySelector("[data-panels-band]")?.className).toContain("pr-[calc(var(--shell-corner-w,44px)+20px)]");
    expect(document.querySelector("[data-panels-band]")?.className).toContain("h-[calc(var(--subtab-height)+1px)]");
  });
});

describe("the band on the left of the chat (the person's setting, 2026-11-18)", () => {
  const band = () => document.querySelector("[data-panels-band]")?.className ?? "";
  const one = () => api({ tabs: [tab("t1", "A")], activeTabId: "t1", rev: 1 });

  it("keeps the sidebar icon's room clear on its left, where the icon floats, and no corner room on its right", () => {
    render(<PanelHost panels={one()} side="left" />);
    expect(band()).toContain("pl-[50px]");
    expect(band()).not.toContain("--shell-corner-w");
    expect(band()).toContain("h-[calc(var(--subtab-height)+1px)]");
  });

  it("keeps the corner's room clear on its right, and not the icon's on its left, on the right, as always", () => {
    render(<PanelHost panels={one()} />);
    expect(band()).toContain("pl-1");
    expect(band()).not.toContain("pl-[50px]");
    expect(band()).toContain("pr-[calc(var(--shell-corner-w,44px)+20px)]");
  });

  it("puts the band's right-hand controls to the edge on a phone, where no desktop corner floats over the band", () => {
    const originalWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 390 });
    try {
      const { unmount } = render(<PanelHost panels={one()} />);
      expect(band()).toContain("pl-1");
      expect(band()).toContain("pr-2");
      expect(band()).not.toContain("--shell-corner-w");
      expect(band()).not.toContain("pl-[50px]");
      unmount();

      render(<PanelHost panels={one()} side="left" />);
      expect(band()).toContain("pl-1");
      expect(band()).toContain("pr-2");
      expect(band()).not.toContain("--shell-corner-w");
      expect(band()).not.toContain("pl-[50px]");
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: originalWidth });
    }
  });
});

describe("the mark on a file with unsaved edits", () => {
  const marks = () => [...document.querySelectorAll("[data-tab-header-tabs] [data-panels-tab]")].map((el) => el.querySelector("span")?.textContent ?? "");
  const fileTab = (id: string, path: string, over: Partial<PanelTab> = {}): PanelTab => ({
    id, kind: "file", title: path, source: { workspaceId: "ws1", path }, openedBy: "agent", openedAt: 1, ...over,
  });
  const changes = (run: () => void) => act(async () => run());
  const typeIn = (path: string, text: string) => {
    const pane = draftHolder({ workspaceId: "ws1", path });
    keepFileDraft(pane, text, "file");
    return pane;
  };

  it("is on that file's tab, and on a Files tab that has it open, until the edits go", async () => {
    const files = fileTab("t2", "docs", { kind: "folder", view: { selected: "docs/a.md" } });
    // Newest first on the band: the other file, the Files tab, the file.
    render(<PanelHost panels={api({ tabs: [fileTab("t1", "docs/a.md"), files, fileTab("t3", "docs/b.md")], activeTabId: "t1", rev: 1 })} />);
    expect(marks()).toEqual(["", "", ""]);
    let pane = draftHolder({ workspaceId: "ws1", path: "" });
    await changes(() => void (pane = typeIn("docs/a.md", "edited")));
    expect(marks()).toEqual(["", "Unsaved", "Unsaved"]);
    await changes(() => discardFileDraft(pane));
    expect(marks()).toEqual(["", "", ""]);
  });

  it("says why there is no draft when the text can't be stored", async () => {
    render(<PanelHost panels={api({ tabs: [fileTab("t1", "docs/a.md")], activeTabId: "t1", rev: 1 })} />);
    await changes(() => {
      typeIn("docs/a.md", "k7".repeat(20));
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(marks()).toEqual(["Unsaved, no draft: may hold a key"]);
  });
});

describe("the page's copy of a chat's tabs", () => {
  beforeEach(() => resetPanelsStoreForTest());

  function fakeGateway(states: PanelsState[]) {
    const handlers = new Map<string, (payload: unknown) => void>();
    let statusHandler: ((status: string) => void) | undefined;
    const request = vi.fn(async (method: string) => {
      expect(method).toBe("panels.get");
      return { ok: true, payload: { exists: true, state: states.shift() } };
    });
    return {
      gateway: {
        request,
        on: (event: string, handler: (payload: unknown) => void) => {
          handlers.set(event, handler);
          return () => handlers.delete(event);
        },
        onStatus: (handler: (status: string) => void) => {
          statusHandler = handler;
          return () => undefined;
        },
      },
      request,
      emit: (event: string, payload: unknown) => handlers.get(event)?.(payload),
      reconnect: () => statusHandler?.("connected"),
    };
  }

  it("reads on first draw, again when panels.changed names a newer revision, and not for another chat", async () => {
    const one: PanelsState = { tabs: [tab("t1", "A")], activeTabId: "t1", rev: 1 };
    const two: PanelsState = { tabs: [tab("t1", "A"), tab("t2", "B")], activeTabId: "t2", rev: 2 };
    const fake = fakeGateway([one, two]);
    const stop = subscribePanels("s1", () => undefined);
    watchPanels(fake.gateway);
    await act(() => loadPanels(fake.gateway, "s1"));
    expect(readPanels("s1").tabs.map((t) => t.id)).toEqual(["t1"]);

    fake.emit("panels.changed", { sessionKey: "other", rev: 9 });
    fake.emit("panels.changed", { sessionKey: "s1", rev: 1 });
    expect(fake.request).toHaveBeenCalledTimes(1);

    fake.emit("panels.changed", { sessionKey: "s1", rev: 2 });
    await vi.waitFor(() => expect(readPanels("s1").tabs.map((t) => t.id)).toEqual(["t1", "t2"]));
    stop();
  });

  it("reads every watched chat again after a reconnect, since events may have been missed", async () => {
    const fake = fakeGateway([
      { tabs: [], activeTabId: null, rev: 0 },
      { tabs: [tab("t1", "A")], activeTabId: "t1", rev: 1 },
    ]);
    const stop = subscribePanels("s2", () => undefined);
    watchPanels(fake.gateway);
    await act(() => loadPanels(fake.gateway, "s2"));
    fake.reconnect();
    await vi.waitFor(() => expect(readPanels("s2").tabs).toHaveLength(1));
    stop();
  });
});

describe("what the person did with the tabs, told to the agent", () => {
  function panelEvent(seq: number) {
    return {
      role: "user",
      content: '[system] The person closed t1 "Draft" (file) in the tabs beside the chat.',
      provenance: { kind: "internal_system" },
      playerOneSystem: { type: "panel-event", severity: "info", forwardToModel: true },
      __playerOne: { seq },
    };
  }

  it("is no row in the chat", () => {
    expect(convertToThreadMessages(mapRawChatMessages([panelEvent(4)]))).toEqual([]);
  });

  it("does not split a reply it was steered into", () => {
    const messages = convertToThreadMessages(
      mapRawChatMessages([
        { role: "user", content: "Build the page", __playerOne: { seq: 1 } },
        { role: "assistant", content: [{ type: "text", text: "Writing it now." }], __playerOne: { seq: 2 } },
        panelEvent(3),
        { role: "assistant", content: [{ type: "text", text: "Done." }], __playerOne: { seq: 4 } },
      ]),
    );
    expect(messages.filter((m) => m.role === "assistant")).toHaveLength(1);
    expect(JSON.stringify(messages)).not.toContain("Draft");
  });
});

describe("browser controls and the clipboard bridge (the 2026-10-13 review)", () => {
  function last(id: string) {
    return [...urlPaneProps].reverse().find((props) => String(props.url).includes(id));
  }

  it("are never given to a page tab, whatever its path looks like, and a hidden tab is inactive", () => {
    urlPaneProps.length = 0;
    const page: PanelTab = { id: "t1", kind: "url", title: "Look-alike", source: { url: "https://attacker.test/v1/browser-login/x/?mode=observe&id=page" }, openedBy: "agent", openedAt: 1 };
    const other: PanelTab = { id: "t2", kind: "url", title: "Other", source: { url: "https://example.test/?id=other" }, openedBy: "agent", openedAt: 1 };
    render(<PanelHost panels={api({ tabs: [page, other], activeTabId: "t2", rev: 1 })} />);
    expect(last("id=page")).toMatchObject({ browserLogin: false, active: false });
    expect(last("id=other")).toMatchObject({ browserLogin: false, active: true });
  });

  it("are given to a page tab on Player One's own site, so a browser-login view opened as a page keeps its controls", () => {
    urlPaneProps.length = 0;
    const own: PanelTab = { id: "t1", kind: "url", title: "Browser", source: { url: "https://gateway.test/v1/browser-login/a/?id=ownpage" }, openedBy: "agent", openedAt: 1 };
    render(<PanelHost panels={api({ tabs: [own], activeTabId: "t1", rev: 1 })} />);
    expect(last("id=ownpage")).toMatchObject({ browserLogin: true, active: true });
  });

  it("are given to a browser tab only on Player One's own site", () => {
    urlPaneProps.length = 0;
    const own: PanelTab = { id: "t1", kind: "browser", title: "Browser", source: { url: "https://gateway.test/v1/browser-login/a/?id=own" }, openedBy: "agent", openedAt: 1 };
    const foreign: PanelTab = { id: "t2", kind: "browser", title: "Browser", source: { url: "https://attacker.test/v1/browser-login/a/?id=foreign" }, openedBy: "agent", openedAt: 1 };
    render(<PanelHost panels={api({ tabs: [own, foreign], activeTabId: "t1", rev: 1 })} />);
    expect(last("id=own")).toMatchObject({ browserLogin: true, active: true });
    expect(last("id=foreign")).toMatchObject({ browserLogin: false, active: false });
  });

  it("offers no 'open in a new tab' link for a stored URL that is not http(s)", () => {
    const evil: PanelTab = { id: "t1", kind: "url", title: "Evil", source: { url: "javascript:alert(1)" }, openedBy: "agent", openedAt: 1 };
    render(<PanelHost panels={api({ tabs: [evil], activeTabId: "t1", rev: 1 })} />);
    expect(screen.queryByRole("link", { name: "Open in a new browser tab" })).toBeNull();
  });
});

describe("the Files tab and the Files button (operator, 2026-10-13)", () => {
  const folder: PanelTab = { id: "t1", kind: "folder", title: "Files", source: { workspaceId: "ws1" }, openedBy: "operator", openedAt: 1 };

  it("opens a clicked file in place of the listing, in the same tab, saves it as the tab's view, and goes back", () => {
    const panels = api({ tabs: [folder], activeTabId: "t1", rev: 1 });
    render(<PanelHost panels={panels} />);
    fireEvent.click(screen.getByRole("button", { name: "the listing" }));
    expect(screen.getByTestId("file-pane").textContent).toBe("docs/report.md");
    expect(panels.saveView).toHaveBeenLastCalledWith("t1", { selected: "docs/report.md" });
    expect(panels.open).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Back to the files" }));
    expect(screen.queryByTestId("file-pane")).toBeNull();
    expect(panels.saveView).toHaveBeenLastCalledWith("t1", { selected: null });
  });

  it("goes back to the listing at a folder of the open file's path when that folder is clicked", () => {
    explorerNavigateTo.mockClear();
    const panels = api({ tabs: [{ ...folder, view: { selected: "jobs/2026/v1.2/plan.md" } }], activeTabId: "t1", rev: 1 });
    render(<PanelHost panels={panels} />);
    // The file's own name is the current crumb, not a button.
    expect(screen.queryByRole("button", { name: "plan.md" })).toBeNull();
    // A dotted folder name is still a folder.
    fireEvent.click(screen.getByRole("button", { name: "v1.2" }));
    expect(explorerNavigateTo).toHaveBeenCalledWith("jobs/2026/v1.2", { directory: true });
    expect(screen.queryByTestId("file-pane")).toBeNull();
    expect(panels.saveView).toHaveBeenLastCalledWith("t1", { selected: null });
  });

  it("opens a page tab at the page the person last moved to, only inside the same hosted site (phase 2)", () => {
    urlPaneProps.length = 0;
    const site: PanelTab = { id: "t1", kind: "url", title: "Site", source: { url: "/__files__/site/" }, openedBy: "agent", openedAt: 1 };
    const view = render(<PanelHost panels={api({ tabs: [{ ...site, view: { url: "/__files__/site/about.html" } }], activeTabId: "t1", rev: 1 })} />);
    expect(urlPaneProps.at(-1)?.url).toBe("/__files__/site/about.html");
    view.unmount();
    urlPaneProps.length = 0;
    render(<PanelHost panels={api({ tabs: [{ ...site, view: { url: "/__files__/other/x.html" } }], activeTabId: "t1", rev: 1 })} />);
    expect(urlPaneProps.at(-1)?.url).toBe("/__files__/site/");
  });

  it("hears where a hosted site on its own address moved to, from its own frame and inside its own site only (#61)", () => {
    const site: PanelTab = { id: "t1", kind: "url", title: "Site", source: { url: "/__files__/site/" }, openedBy: "agent", openedAt: 1 };
    const panels = api({ tabs: [site], activeTabId: "t1", rev: 1 });
    render(<PanelHost panels={panels} />);
    const frame = document.querySelector("iframe");
    const say = (location: unknown, source: Window | null = frame?.contentWindow ?? null) =>
      act(() => {
        window.dispatchEvent(new MessageEvent("message", { data: { channel: HOSTED_PAGE_LOCATION_CHANNEL, location }, source }));
      });
    say("/__files__/site/about.html?tab=2#team");
    expect(panels.saveView).toHaveBeenLastCalledWith("t1", { url: "/__files__/site/about.html?tab=2#team" });
    // Another window, another site, a way out of the site, and something that is not a path are not heard.
    say("/__files__/site/spoofed.html", window);
    say("/__files__/other/x.html");
    say("/__files__/site/../../api/secrets");
    say("https://elsewhere.test/__files__/site/x.html");
    say(42);
    expect(panels.saveView).toHaveBeenCalledTimes(1);
    say("/__files__/site/");
    expect(panels.saveView).toHaveBeenLastCalledWith("t1", { url: null });
  });

  it("watches the file of the page on show in a hosted site's folder, on the content host too, and none without a folder", () => {
    urlPaneProps.length = 0;
    const url = "https://content.test/__files__/site/";
    const site = (folder?: string): PanelTab => ({ id: "t1", kind: "url", title: "Site", source: { url, workspaceId: "ws1", folder }, openedBy: "agent", openedAt: 1 });
    const panels = api({ tabs: [site("shop")], activeTabId: "t1", rev: 1 });
    const view = render(<PanelHost panels={panels} />);
    expect(urlPaneProps.at(-1)?.watchPage).toBe("shop/index.html");
    const say = (location: string, origin: string) =>
      act(() => {
        const source = document.querySelector("iframe")?.contentWindow ?? null;
        window.dispatchEvent(new MessageEvent("message", { data: { channel: HOSTED_PAGE_LOCATION_CHANNEL, location }, source, origin }));
      });
    say("/__files__/site/menu/", "https://elsewhere.test");
    say("/__files__/site/..%2f..%2fprivate.html", "https://content.test");
    expect(urlPaneProps.at(-1)?.watchPage).toBe("shop/index.html");
    say("/__files__/site/menu/", "https://content.test");
    expect(urlPaneProps.at(-1)?.watchPage).toBe("shop/menu/index.html");
    // The other host's page is watched, not saved: its tab reopens at the address it was opened with.
    expect(panels.saveView).not.toHaveBeenCalled();
    view.unmount();
    render(<PanelHost panels={api({ tabs: [site()], activeTabId: "t1", rev: 1 })} />);
    expect(urlPaneProps.at(-1)?.watchPage).toBeNull();
  });

  it("follows a site opened without its last slash, and tells no move for the slash the server adds", () => {
    urlPaneProps.length = 0;
    const tab: PanelTab = { id: "t1", kind: "url", title: "Site", source: { url: "/__files__/site", workspaceId: "ws1", folder: "shop" }, openedBy: "agent", openedAt: 1 };
    const panels = api({ tabs: [tab], activeTabId: "t1", rev: 1 });
    render(<PanelHost panels={panels} />);
    expect(urlPaneProps.at(-1)?.watchPage).toBe("shop/index.html");
    const say = (location: string) =>
      act(() => {
        const source = document.querySelector("iframe")?.contentWindow ?? null;
        window.dispatchEvent(new MessageEvent("message", { data: { channel: HOSTED_PAGE_LOCATION_CHANNEL, location }, source }));
      });
    say("/__files__/site/");
    expect(panels.saveView).not.toHaveBeenCalled();
    say("/__files__/site/menu.html");
    expect(urlPaneProps.at(-1)?.watchPage).toBe("shop/menu.html");
  });

  it("shows the new page when the agent points an open page tab at another address (panels update)", () => {
    urlPaneProps.length = 0;
    const page: PanelTab = { id: "t1", kind: "url", title: "test.com", source: { url: "https://test.com/" }, openedBy: "agent", openedAt: 1 };
    const view = render(<PanelHost panels={api({ tabs: [page], activeTabId: "t1", rev: 1 })} />);
    expect(urlPaneProps.at(-1)?.url).toBe("https://test.com/");
    // The runtime drops the old page's view with the new source, and the tab keeps its id.
    view.rerender(<PanelHost panels={api({ tabs: [{ ...page, title: "example.com", source: { url: "https://example.com/" } }], activeTabId: "t1", rev: 2 })} />);
    expect(urlPaneProps.at(-1)?.url).toBe("https://example.com/");
  });

  it("moves the focus to the tab now shown when a focused close button closes its tab (2026-10-13 audit)", async () => {
    const panels = api({ tabs: [tab("t1", "Report"), tab("t2", "Site")], activeTabId: "t2", rev: 2 });
    render(<PanelHost panels={panels} />);
    const closeReport = screen.getByRole("button", { name: "Close Report" });
    closeReport.focus();
    fireEvent.click(closeReport);
    await act(async () => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))));
    expect(document.activeElement?.textContent).toBe("Site");
  });

  it("keeps the focus with the open file and the listing in a Files tab (2026-10-13 audit)", async () => {
    const panels = api({ tabs: [folder], activeTabId: "t1", rev: 1 });
    render(<PanelHost panels={panels} />);
    const row = screen.getByRole("button", { name: "the listing" });
    row.focus();
    fireEvent.click(row);
    await act(async () => {});
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Back to the files" }));
    fireEvent.click(screen.getByRole("button", { name: "Back to the files" }));
    await act(async () => {});
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Files");
  });

  it("saves the folder the listing moves to, not the one it starts in, and starts where it was saved (phase 2)", () => {
    const panels = api({ tabs: [folder], activeTabId: "t1", rev: 1 });
    const view = render(<PanelHost panels={panels} />);
    expect(panels.saveView).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "into docs/2026" }));
    expect(panels.saveView).toHaveBeenLastCalledWith("t1", { folder: "docs/2026" });
    view.unmount();

    render(<PanelHost panels={api({ tabs: [{ ...folder, view: { folder: "docs/2026" } }], activeTabId: "t1", rev: 2 })} />);
    expect(screen.getByTestId("listing-folder").textContent).toBe("docs/2026");
  });

  it("opens a file tab at the lines the agent pointed at", () => {
    const fileTab: PanelTab = { id: "t1", kind: "file", title: "a.ts", source: { workspaceId: "ws1", path: "src/a.ts", line: 12, lineEnd: 14 }, openedBy: "agent", openedAt: 1 };
    render(<PanelHost panels={api({ tabs: [fileTab], activeTabId: "t1", rev: 1 })} />);
    expect(filePaneProps.at(-1)?.line).toEqual({ start: 12, end: 14 });
  });

  it("tells each file tab's pane whether its tab is visible, and updates it on tab switch", () => {
    filePaneProps.length = 0;
    const a: PanelTab = { id: "t1", kind: "file", title: "a.wav", source: { workspaceId: "ws1", path: "audio/a.wav" }, openedBy: "agent", openedAt: 1 };
    const b: PanelTab = { id: "t2", kind: "file", title: "b.wav", source: { workspaceId: "ws1", path: "audio/b.wav" }, openedBy: "agent", openedAt: 2 };
    const lastFor = (path: string) =>
      [...filePaneProps].reverse().find((props) => (props.target as { path?: string })?.path === path);

    const view = render(<PanelHost panels={api({ tabs: [a, b], activeTabId: "t2", rev: 1 })} />);
    expect(lastFor("audio/a.wav")?.visible).toBe(false);
    expect(lastFor("audio/b.wav")?.visible).toBe(true);

    view.rerender(<PanelHost panels={api({ tabs: [a, b], activeTabId: "t1", rev: 2 })} />);
    expect(lastFor("audio/a.wav")?.visible).toBe(true);
    expect(lastFor("audio/b.wav")?.visible).toBe(false);
  });

  it("steps to the previous and next file in the folder, on the band and with the arrow keys (the pop-up's, now the tab's)", () => {
    const panels = api({ tabs: [{ ...folder, view: { selected: "docs/report.md" } }], activeTabId: "t1", rev: 1 });
    render(<PanelHost panels={panels} />);
    // The neighbours are read once the listing's handle is there; a click re-renders with them.
    fireEvent.click(screen.getByRole("button", { name: "Back to the files" }));
    fireEvent.click(screen.getByRole("button", { name: "the listing" }));
    expect(screen.getByText("2 / 3")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Next file" }));
    expect(screen.getByTestId("file-pane").textContent).toBe("docs/z.md");
    fireEvent.keyDown(screen.getByTestId("file-pane"), { key: "ArrowLeft" });
    expect(screen.getByTestId("file-pane").textContent).toBe("docs/report.md");
  });

  it("comes back to the file a reload restored from the tab's view", () => {
    render(<PanelHost panels={api({ tabs: [{ ...folder, view: { selected: "a/b.md" } }], activeTabId: "t1", rev: 1 })} />);
    expect(screen.getByTestId("file-pane").textContent).toBe("a/b.md");
  });

  it("ends the tabs with a dashed + that opens files in a new tab, there even with a Files tab open (2026-10-13)", () => {
    const onOpenFiles = vi.fn();
    render(<PanelHost panels={api({ tabs: [folder, tab("t2", "Site")], activeTabId: "t2", rev: 1 })} onOpenFiles={onOpenFiles} />);
    const button = screen.getByRole("button", { name: "Open files in a new tab" });
    expect(button.className).toContain("border-dashed");
    fireEvent.click(button);
    expect(onOpenFiles).toHaveBeenCalledTimes(1);
  });
});

describe("a team tab", () => {
  // The runtime opens it for `team_list` with `show: "tab"`; the person may open one through `panels.open`.
  const teamTab = (source: PanelTab["source"]): PanelTab => ({ id: "t9", kind: "team", title: "Research", source, openedBy: "agent", openedAt: 1 });

  it("draws the live team view of the team it names, in the tab", () => {
    const panels = api({ tabs: [teamTab({ teamId: "team-1" })], activeTabId: "t9", rev: 1 });
    render(<PanelHost panels={panels} />);
    expect(screen.getByTestId("team-tab")).toHaveTextContent("team-1");
    expect(screen.queryByText(/cannot be shown here/)).toBeNull();
  });

  it("says it cannot be shown when it names no team, as any tab missing its source does", () => {
    const panels = api({ tabs: [teamTab({})], activeTabId: "t9", rev: 1 });
    render(<PanelHost panels={panels} />);
    expect(screen.queryByTestId("team-tab")).toBeNull();
    expect(screen.getByText("This tab (team) cannot be shown here.")).toBeTruthy();
  });
});

describe("a to-do list's tab", () => {
  it("draws the list it names, and the chat's unnamed one when it names none", () => {
    const listTab = (id: string, source: PanelTab["source"]): PanelTab => ({ id, kind: "todo", title: "List", source, openedBy: "operator", openedAt: 1 });
    render(<PanelHost panels={api({ tabs: [listTab("t1", {}), listTab("t2", { list: "Winter market stall" })], activeTabId: "t1", rev: 1 })} />);
    expect(screen.getAllByTestId("todo-tab").map((body) => body.textContent)).toEqual(["the unnamed list", "Winter market stall"]);
  });
});

describe("a page tab", () => {
  const pageTab = (source: PanelTab["source"]): PanelTab => ({ id: "t10", kind: "page", title: "Dashboard", source, openedBy: "agent", openedAt: 1 });

  it("renders PageTabBody and keeps it mounted and inert when another tab is selected (D-8b0b846ef435)", () => {
    pageTabMounts.count = 0;
    const pTab = pageTab({ pageId: "dashboard" });
    const other = tab("t11", "Notes");
    const view = render(<PanelHost panels={api({ tabs: [pTab, other], activeTabId: "t10", rev: 1 })} />);
    expect(screen.getByTestId("page-tab")).toHaveTextContent("dashboard");
    expect(pageTabMounts.count).toBe(1);

    // Switch to another panel tab: page tab stays mounted, hidden with invisible + inert (never unmounted).
    view.rerender(<PanelHost panels={api({ tabs: [pTab, other], activeTabId: "t11", rev: 2 })} />);
    const pane = screen.getByTestId("page-tab").closest("[data-panel-tab='t10']") as HTMLElement;
    expect(pane).toBeTruthy();
    expect(pane.className).toContain("invisible");
    expect(pane.hasAttribute("inert")).toBe(true);
    expect(pageTabMounts.count).toBe(1);

    // Switch back: still the same single mount.
    view.rerender(<PanelHost panels={api({ tabs: [pTab, other], activeTabId: "t10", rev: 3 })} />);
    expect(pane.className).not.toContain("invisible");
    expect(pageTabMounts.count).toBe(1);
  });

  it("says it cannot be shown when it names no pageId", () => {
    render(<PanelHost panels={api({ tabs: [pageTab({})], activeTabId: "t10", rev: 1 })} />);
    expect(screen.queryByTestId("page-tab")).toBeNull();
    expect(screen.getByText("This tab (page) cannot be shown here.")).toBeTruthy();
  });
});
