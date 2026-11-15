/** @vitest-environment jsdom */

// The frame of the "Chat settings" modal (private-repo/1p/plans/session-compaction-strategies/
// sections/08-the-session-modal.md): the dialog, its flat side menu drawn from a list (a section is one item, and in
// an area of one section a page is), the open item's pages as tabs in the pane's header (Frank, 2026-11-16: "move
// settings / history pinned/add into tabs on the right for those pages ... into the sticky header"), and the contract
// a page is given. On a desktop the menu runs down a rail and the open item's title heads its pane; on a phone the
// frame is a sheet with a row of tabs per area under its title (frame-layout.ts). The pages here
// are placeholders; no real page is needed to prove the frame. Sizes and boxes are measured in a browser
// (e2e/chat-settings-layout.spec.ts); the address's rules have their own file (chat-settings-address.test.ts).

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { lazy, useState, type ComponentType } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatSettingsDialog } from "@/components/chat-settings/ChatSettingsDialog";
import { rememberChatSettingsOpener } from "@/components/chat-settings/chat-settings-opener";
import type {
  ChatSettingsArea,
  ChatSettingsPage,
  ChatSettingsPageProps,
  ChatSettingsSection,
} from "@/components/chat-settings/contract";

const CHAT = { sessionKey: "agent:main:thread-1", readOnly: false };

const seen = vi.hoisted(() => ({ props: [] as unknown[] }));
// Which surface the frame is drawn on: the desktop unless a test says the phone.
const surface = vi.hoisted(() => ({ desktop: true }));
vi.mock("@/hooks/use-surface", () => ({
  useSurface: () => ({
    surface: surface.desktop ? "desktop" : "mobile",
    desktop: surface.desktop,
    mobile: !surface.desktop,
    sidekickPanel: false,
  }),
}));

function placeholder(label: string): ComponentType<ChatSettingsPageProps> {
  return function PlaceholderPage(props: ChatSettingsPageProps) {
    seen.props.push(props);
    // State of the page's own, so a test can see whether the page was mounted again.
    const [presses, setPresses] = useState(0);
    return (
      <div>
        <p>{label} body</p>
        <button type="button" onClick={() => setPresses((count) => count + 1)}>
          {label} control
        </button>
        <p data-presses>{presses}</p>
      </div>
    );
  };
}

function page(id: string, label: string, over: Partial<ChatSettingsPage> = {}): ChatSettingsPage {
  return { id, label, component: placeholder(label), appliesTo: () => true, ...over };
}

// Two sections of two pages each, as Compaction and Pinned items are, and one of a single page.
const ALPHA: ChatSettingsSection = { id: "alpha", label: "Alpha", pages: [page("one", "One"), page("two", "Two")] };
const BETA: ChatSettingsSection = { id: "beta", label: "Beta", pages: [page("three", "Three"), page("four", "Four")] };
const GAMMA: ChatSettingsSection = { id: "gamma-ray", label: "Gamma ray", pages: [page("only", "Only")] };

/** An area holding the sections: This chat, as the modal's own is. */
const thisChat = (sections: readonly ChatSettingsSection[]): ChatSettingsArea => ({
  id: "chat",
  label: "This chat",
  description: "These apply to this chat only.",
  sections,
});
// All chats, as the modal's own is: one section, its pages directly under the area's line.
const ALL: ChatSettingsArea = {
  id: "all",
  label: "All chats",
  description: "These apply to every chat.",
  dividerAbove: true,
  pagesInMenu: true,
  sections: [{ id: "all", label: "All chats", pages: [page("display", "Display"), page("messages", "Messages")] }],
};

function Harness({
  sections,
  areas,
  initial = "alpha/one",
  chat = CHAT,
  onClose = () => {},
}: {
  sections?: readonly ChatSettingsSection[];
  /** In place of `sections`: the areas themselves. */
  areas?: readonly ChatSettingsArea[];
  initial?: string;
  chat?: { sessionKey: string; readOnly: boolean };
  onClose?: () => void;
}) {
  const [active, setActive] = useState(initial);
  const shown = areas ?? (sections && sections.length > 0 ? [thisChat(sections)] : []);
  return (
    <ChatSettingsDialog
      chat={chat}
      areas={shown}
      opensOn="chat"
      open
      activePage={active}
      onSelectPage={setActive}
      onClose={onClose}
    />
  );
}

const tabNames = (within_: HTMLElement) => within(within_).getAllByRole("tab").map((tab) => tab.textContent);
/** The open item's pages, the strip of tabs in the pane's header (`ResponsiveTab` buttons, the open one current). */
const pageTabs = (dialog: HTMLElement) => dialog.querySelector<HTMLElement>("[data-chat-settings-page-tabs]");
const pageTab = (dialog: HTMLElement, name: string) => within(pageTabs(dialog)!).getByRole("button", { name });

afterEach(() => {
  cleanup();
  seen.props.length = 0;
  surface.desktop = true;
  rememberChatSettingsOpener(null);
});

describe("the chat settings frame", () => {
  it("is a dialog named Chat settings, whose menu is one flat list, a section one item, with no titles", async () => {
    render(<Harness sections={[ALPHA, BETA, GAMMA]} />);

    const dialog = await screen.findByRole("dialog", { name: "Chat settings" });
    expect(dialog).toHaveAccessibleDescription("These apply to this chat only.");
    // The area's items are one tab list named by the area: a section is one item, whatever its pages.
    expect(tabNames(within(dialog).getByRole("tablist", { name: "This chat" }))).toEqual(["Alpha", "Beta", "Gamma ray"]);
    // No group headers and no sub-lists: the dialog's title is the only heading.
    expect(within(dialog).getAllByRole("heading").map((heading) => heading.textContent)).toEqual(["Chat settings"]);
    expect(within(dialog).getByRole("tab", { name: "Alpha" })).toHaveAttribute("aria-selected", "true");
    // The panel is named by the open item.
    expect(within(dialog).getByRole("tabpanel", { name: "Alpha" })).toHaveTextContent("One body");
  });

  it("puts the open item's pages as tabs in the pane's header, and opens a page from its tab", async () => {
    render(<Harness sections={[ALPHA, GAMMA]} />);
    const dialog = await screen.findByRole("dialog");
    const strip = pageTabs(dialog);
    expect(strip).toHaveAttribute("role", "navigation");
    expect(strip).toHaveAccessibleName("Alpha pages");
    expect(within(strip!).getAllByRole("button").map((tab) => tab.textContent)).toEqual(["One", "Two"]);
    expect(pageTab(dialog, "One")).toHaveAttribute("aria-current", "page");
    // In the header, not the body: it stays while the body scrolls.
    expect(dialog.querySelector("[data-chat-settings-pane]")).toContainElement(strip);
    expect(within(dialog).getByRole("tabpanel")).not.toContainElement(strip);

    fireEvent.click(pageTab(dialog, "Two"));

    expect(await within(dialog).findByText("Two body")).toBeInTheDocument();
    expect(pageTab(dialog, "Two")).toHaveAttribute("aria-current", "page");
    expect(within(dialog).getByRole("tab", { name: "Alpha" })).toHaveAttribute("aria-selected", "true");
  });

  it("draws an item of one page with no tabs", async () => {
    render(<Harness sections={[ALPHA, GAMMA]} initial="gamma-ray" />);
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByRole("tabpanel", { name: "Gamma ray" })).toHaveTextContent("Only body");
    expect(pageTabs(dialog)).toBeNull();
  });

  it("marks itself for the site assistant with the page on screen, so the assistant knows where the person is", async () => {
    render(<Harness sections={[ALPHA, GAMMA]} />);
    const dialog = await screen.findByRole("dialog", { name: "Chat settings" });
    expect(dialog).toHaveAttribute("data-assist-surface", "Chat settings › This chat › Alpha › One");

    fireEvent.mouseDown(within(dialog).getByRole("tab", { name: "Gamma ray" }), { button: 0 });

    await waitFor(() => expect(dialog).toHaveAttribute("data-assist-surface", "Chat settings › This chat › Gamma ray"));
  });

  it("gives the open page the chat's session key and whether it is read-only, and nothing else", async () => {
    render(<Harness sections={[ALPHA]} chat={{ sessionKey: "agent:scout:thread-9", readOnly: true }} />);
    await screen.findByText("One body");

    expect(seen.props.length).toBeGreaterThan(0);
    for (const props of seen.props) {
      expect(props).toEqual({ sessionKey: "agent:scout:thread-9", readOnly: true });
    }
  });

  // The tab strip fits its tabs by measuring them, which jsdom cannot, so the list is given whole at the start here.
  it("shows a page added to a section, and a section added to the list, with no change to the frame", async () => {
    render(<Harness sections={[{ ...ALPHA, pages: [...ALPHA.pages, page("five", "Five")] }, BETA, GAMMA]} />);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("tab", { name: "Beta" })).toBeInTheDocument();
    fireEvent.click(pageTab(dialog, "Five"));

    expect(await screen.findByText("Five body")).toBeInTheDocument();
  });

  it("opens the page it is told to, on its item and its tab, and the nearest one for an address it does not hold", async () => {
    const { unmount } = render(<Harness sections={[ALPHA, BETA]} initial="beta/four" />);
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("Four body")).toBeInTheDocument();
    expect(within(dialog).getByRole("tab", { name: "Beta" })).toHaveAttribute("aria-selected", "true");
    expect(pageTab(dialog, "Four")).toHaveAttribute("aria-current", "page");
    unmount();

    // A section's bare id opens its first page; an unknown section, the first page of the first section.
    const second = render(<Harness sections={[ALPHA, BETA]} initial="beta" />);
    expect(await screen.findByText("Three body")).toBeInTheDocument();
    second.unmount();
    render(<Harness sections={[ALPHA, BETA]} initial="not-a-section" />);
    expect(await screen.findByText("One body")).toBeInTheDocument();
  });

  it("moves through every item with the arrow keys, Home and End, opening the item's first page", async () => {
    render(<Harness sections={[ALPHA, BETA, GAMMA]} initial="alpha/two" />);
    const alpha = await screen.findByRole("tab", { name: "Alpha" });
    expect(screen.getByRole("tablist", { name: "This chat" })).toHaveAttribute("aria-orientation", "vertical");
    alpha.focus();

    fireEvent.keyDown(alpha, { key: "ArrowDown" });
    await waitFor(() => expect(screen.getByRole("tab", { name: "Beta" })).toHaveFocus());
    expect(await screen.findByText("Three body")).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("tab", { name: "Beta" }), { key: "End" });
    await waitFor(() => expect(screen.getByRole("tab", { name: "Gamma ray" })).toHaveFocus());
    fireEvent.keyDown(screen.getByRole("tab", { name: "Gamma ray" }), { key: "ArrowDown" });
    await waitFor(() => expect(screen.getByRole("tab", { name: "Alpha" })).toHaveFocus());
    expect(await screen.findByText("One body")).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("tab", { name: "Alpha" }), { key: "ArrowUp" });
    await waitFor(() => expect(screen.getByRole("tab", { name: "Gamma ray" })).toHaveFocus());
  });

  it("is one tab stop in the menu: only the open item takes Tab", async () => {
    render(<Harness sections={[ALPHA, BETA]} initial="beta/four" />);
    const dialog = await screen.findByRole("dialog");
    const stops = within(dialog).getAllByRole("tab").filter((tab) => tab.tabIndex === 0);
    expect(stops.map((tab) => tab.textContent)).toEqual(["Beta"]);
    for (const list of within(dialog).getAllByRole("tablist")) expect(list.tabIndex).toBe(-1);
  });

  it("closes on Escape", async () => {
    const onClose = vi.fn();
    render(<Harness sections={[ALPHA]} onClose={onClose} />);
    const dialog = await screen.findByRole("dialog");

    fireEvent.keyDown(dialog, { key: "Escape" });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes from its close button", async () => {
    const onClose = vi.fn();
    render(<Harness sections={[ALPHA]} onClose={onClose} />);

    fireEvent.click(await screen.findByRole("button", { name: "Close" }));

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // Radix's focus scope loops Tab at the dialog's last control. Shift+Tab and the focus guards need a
  // real keyboard, which the browser pass covers and jsdom cannot.
  it("traps focus: Tab from the last control goes back to the menu, not out of the dialog", async () => {
    render(<Harness sections={[ALPHA, GAMMA]} />);
    const dialog = await screen.findByRole("dialog");
    const last = within(dialog).getByRole("button", { name: "One control" });
    last.focus();

    fireEvent.keyDown(last, { key: "Tab" });

    expect(within(dialog).getByRole("tab", { name: "Alpha" })).toHaveFocus();
  });

  // Left to Radix, focus lands on the tab panel, which the page's focus ring then outlines whole.
  it("puts focus on the open item when it opens", async () => {
    const { unmount } = render(<Harness sections={[ALPHA, BETA]} />);
    await waitFor(() => expect(screen.getByRole("tab", { name: "Alpha" })).toHaveFocus());
    unmount();

    render(<Harness sections={[ALPHA, BETA]} initial="beta/four" />);
    await waitFor(() => expect(screen.getByRole("tab", { name: "Beta" })).toHaveFocus());
  });

  // One ring, the site's own keyboard ring (the global :focus-visible outline, at its tested contrast), drawn
  // inside the item as the sidebar's rows draw it: a row on a phone scrolls sideways and would cut a ring standing
  // outside, and a heavy dark ring round the only item read as a box. The primitive's ring is turned off.
  it.each([
    ["the rail", true],
    ["a phone's row", false],
  ])("draws one focus ring on an item of %s, the site's own, inside it", async (_where, desktop) => {
    surface.desktop = desktop;
    render(<Harness sections={[ALPHA, GAMMA]} />);
    const tab = await screen.findByRole("tab", { name: "Alpha" });
    const classes = tab.className.split(/\s+/);
    expect(classes).toContain("focus-visible:outline-offset-[-2px]");
    expect(classes).toContain("focus-visible:ring-0");
    expect(classes).toContain("focus-visible:ring-offset-0");
    expect(classes).not.toContain("focus-visible:outline-none");
    expect(classes).not.toContain("focus-visible:ring-2");
  });

  it("gives focus back to the control that opened it", async () => {
    function Opener() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button
            type="button"
            onClick={(event) => {
              rememberChatSettingsOpener(event.currentTarget);
              setOpen(true);
            }}
          >
            Open settings
          </button>
          <ChatSettingsDialog
            chat={CHAT}
            areas={[thisChat([ALPHA])]}
            opensOn="chat"
            open={open}
            activePage="alpha/one"
            onSelectPage={() => {}}
            onClose={() => setOpen(false)}
          />
        </>
      );
    }
    render(<Opener />);
    const opener = screen.getByRole("button", { name: "Open settings" });
    fireEvent.click(opener);
    const dialog = await screen.findByRole("dialog");

    fireEvent.keyDown(dialog, { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it("waits for a lazy page and says so while it loads", async () => {
    let release: (page: ComponentType<ChatSettingsPageProps>) => void = () => {};
    const Slow = lazy(
      () => new Promise<{ default: ComponentType<ChatSettingsPageProps> }>((resolve) => {
        release = (component) => resolve({ default: component });
      }),
    );
    const slow: ChatSettingsSection = { id: "slow", label: "Slow", pages: [page("page", "Slow page", { component: Slow })] };
    render(<Harness sections={[slow]} initial="slow" />);

    // Nothing at once: a page whose code comes quickly never flashes the line.
    await screen.findByRole("dialog");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(await screen.findByRole("status")).toHaveTextContent("Loading…");

    release(placeholder("Slow"));
    expect(await screen.findByText("Slow body")).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("draws nothing when no section is in the list", () => {
    render(<Harness sections={[]} initial="alpha" />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("is a large dialog on a desktop: the menu down a rail beside the pane, and the open item's title over its pane", async () => {
    render(<Harness sections={[ALPHA, GAMMA]} />);
    const dialog = await screen.findByRole("dialog", { name: "Chat settings" });
    expect(dialog).toHaveAttribute("data-chat-settings-layout", "rail");
    const rail = dialog.querySelector("[data-chat-settings-nav]");
    const pane = dialog.querySelector("[data-chat-settings-pane]");
    expect(rail).toContainElement(within(dialog).getByRole("tablist", { name: "This chat" }));
    expect(rail).toContainElement(within(dialog).getByRole("heading", { name: "Chat settings" }));
    expect(pane).toContainElement(within(dialog).getByRole("tabpanel"));
    // The pane's title is the open item, the tabs under it name the page, and its close stands beside it. The title
    // is for the eye: assistive technology hears it as the tab and the panel's name.
    const title = () => pane?.querySelector("[data-chat-settings-pane-title]");
    expect(title()).toHaveTextContent(/^Alpha$/);
    expect(title()).toHaveAttribute("aria-hidden", "true");
    const close = within(dialog).getByRole("button", { name: "Close" });
    expect(pane).toContainElement(close);
    expect(within(dialog).getAllByRole("button", { name: "Close" })).toHaveLength(1);

    fireEvent.mouseDown(within(dialog).getByRole("tab", { name: "Gamma ray" }), { button: 0 });
    await waitFor(() => expect(title()).toHaveTextContent(/^Gamma ray$/));
  });

  it("is a sheet on a phone: the title and close in a row, then a row of tabs per area, and the page's tabs in the pane", async () => {
    surface.desktop = false;
    render(<Harness areas={[thisChat([ALPHA, BETA, GAMMA]), ALL]} />);
    const dialog = await screen.findByRole("dialog", { name: "Chat settings" });
    expect(dialog).toHaveAttribute("data-chat-settings-layout", "sheet");
    const items = within(dialog).getByRole("tablist", { name: "This chat" });
    expect(items).toHaveAttribute("aria-orientation", "horizontal");
    const close = within(dialog).getByRole("button", { name: "Close" });
    // The close comes before the rows, so the keyboard meets it with the title.
    expect(close.compareDocumentPosition(items) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(dialog.querySelector("[data-chat-settings-pane-title]")).toBeNull();
    // A row per area, the All chats line between them, and the page's tabs at the top of the pane.
    const rows = Array.from(dialog.querySelectorAll<HTMLElement>("[data-chat-settings-area-items]"));
    expect(rows.map((row) => row.dataset.chatSettingsAreaItems)).toEqual(["chat", "all"]);
    expect(dialog.querySelector("[data-chat-settings-sections]")).toContainElement(within(dialog).getByRole("separator", { name: "All chats" }));
    expect(dialog.querySelector("[data-chat-settings-pane]")).toContainElement(pageTabs(dialog));
    expect(dialog.querySelector("[data-chat-settings-pane] [data-chat-settings-scope]")).toHaveTextContent("These apply to this chat only.");

    // Left and right run through every item, across the line; down and up too, as the rows stand one under another.
    const beta = within(items).getByRole("tab", { name: "Beta" });
    beta.focus();
    fireEvent.keyDown(beta, { key: "ArrowRight" });
    await waitFor(() => expect(screen.getByRole("tab", { name: "Gamma ray" })).toHaveFocus());
    fireEvent.keyDown(screen.getByRole("tab", { name: "Gamma ray" }), { key: "ArrowDown" });
    await waitFor(() => expect(screen.getByRole("tab", { name: "Display" })).toHaveFocus());
    fireEvent.keyDown(screen.getByRole("tab", { name: "Display" }), { key: "ArrowLeft" });
    await waitFor(() => expect(screen.getByRole("tab", { name: "Gamma ray" })).toHaveFocus());
  });

  it("lists This chat's items, then a line saying All chats, then All chats' pages as items, with no choice of area", async () => {
    // Frank, 2026-11-16: "no more 'all chats \ this chat' switch ... a single list with a divider showing the change".
    render(<Harness areas={[thisChat([ALPHA, GAMMA]), ALL]} initial="alpha/two" />);
    const dialog = await screen.findByRole("dialog", { name: "Chat settings" });
    expect(within(dialog).queryByRole("radio")).not.toBeInTheDocument();
    expect(within(dialog).getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Alpha", "Gamma ray", "Display", "Messages"]);
    const line = within(dialog).getByRole("separator", { name: "All chats" });
    const order = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(order(within(dialog).getByRole("tab", { name: "Gamma ray" }), line)).toBe(true);
    expect(order(line, within(dialog).getByRole("tab", { name: "Display" }))).toBe(true);
    expect(tabNames(within(dialog).getByRole("tablist", { name: "All chats" }))).toEqual(["Display", "Messages"]);
    expect(dialog).toHaveAccessibleDescription("These apply to this chat only.");

    fireEvent.mouseDown(within(dialog).getByRole("tab", { name: "Display" }), { button: 0 });

    expect(await within(dialog).findByRole("tabpanel", { name: "Display" })).toHaveTextContent("Display body");
    // The page says which it edits: its title keeps the area's name, and the line under it says what it applies to.
    expect(dialog).toHaveAccessibleDescription("These apply to every chat.");
    expect(dialog.querySelector("[data-chat-settings-pane-title]")).toHaveTextContent(/^All chatsDisplay$/);
    expect(pageTabs(dialog)).toBeNull();
    expect(dialog).toHaveAttribute("data-chat-settings-area", "all");
    expect(dialog).toHaveAttribute("data-assist-surface", "Chat settings › All chats › Display");
  });

  it("tells apart a page both areas hold, This chat's Messages and All chats' Messages, by its title and its line", async () => {
    const messages: ChatSettingsSection = { id: "messages", label: "Messages", pages: [page("agents", "Between agents")] };
    render(<Harness areas={[thisChat([ALPHA, messages]), ALL]} initial="messages/agents" />);
    const dialog = await screen.findByRole("dialog", { name: "Chat settings" });
    expect(within(dialog).getAllByRole("tab", { name: "Messages" })).toHaveLength(2);
    const title = () => dialog.querySelector("[data-chat-settings-pane-title]");
    expect(title()).toHaveTextContent(/^Messages$/);
    expect(dialog).toHaveAccessibleDescription("These apply to this chat only.");

    fireEvent.mouseDown(within(within(dialog).getByRole("tablist", { name: "All chats" })).getByRole("tab", { name: "Messages" }), { button: 0 });

    await waitFor(() => expect(title()).toHaveTextContent(/^All chatsMessages$/));
    expect(dialog).toHaveAccessibleDescription("These apply to every chat.");
  });

  it("opens on This chat for an address that names no section", async () => {
    render(<Harness areas={[thisChat([ALPHA, GAMMA]), ALL]} initial="" />);
    expect(await screen.findByRole("tabpanel", { name: "Alpha" })).toHaveTextContent("One body");
  });

  it("shows All chats alone under its line where there is no chat yet, and This chat alone with no line", async () => {
    const { unmount } = render(<Harness areas={[ALL]} initial="" />);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("separator", { name: "All chats" })).toBeInTheDocument();
    expect(within(dialog).getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Display", "Messages"]);
    unmount();

    render(<Harness sections={[ALPHA, GAMMA]} />);
    expect(within(await screen.findByRole("dialog")).queryByRole("separator")).not.toBeInTheDocument();
  });

  it("keeps the open page mounted when the window crosses between a desktop and a phone", async () => {
    const { rerender } = render(<Harness sections={[ALPHA]} />);
    fireEvent.click(await screen.findByRole("button", { name: "One control" }));
    expect(document.querySelector("[data-presses]")).toHaveTextContent("1");

    surface.desktop = false;
    rerender(<Harness sections={[ALPHA]} />);

    expect(await screen.findByRole("dialog")).toHaveAttribute("data-chat-settings-layout", "sheet");
    expect(document.querySelector("[data-presses]")).toHaveTextContent("1");
  });
});
