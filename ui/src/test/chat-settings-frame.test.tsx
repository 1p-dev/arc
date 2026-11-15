/** @vitest-environment jsdom */

// The frame of the "Chat settings" modal (private-repo/1p/plans/session-compaction-strategies/
// sections/08-the-session-modal.md): the dialog, its side menu of sections drawn from a list, each a title over its
// pages (Frank, 2026-11-13: "make the side menu not clickable (they're just titles) with sub pages/tabs under them"),
// and the contract a page is given. On a desktop the menu runs down a rail and the open page's place heads its pane;
// on a phone the frame is a sheet with a row of tabs per section under its title (frame-layout.ts). The pages here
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

afterEach(() => {
  cleanup();
  seen.props.length = 0;
  surface.desktop = true;
  rememberChatSettingsOpener(null);
});

describe("the chat settings frame", () => {
  it("is a dialog named Chat settings, whose menu is a title per section over its pages, the pages the only items", async () => {
    render(<Harness sections={[ALPHA, BETA]} />);

    const dialog = await screen.findByRole("dialog", { name: "Chat settings" });
    expect(dialog).toHaveAccessibleDescription("These apply to this chat only.");
    // Each section's title is a heading; its pages are a tab list named by it.
    const alpha = within(dialog).getByRole("tablist", { name: "Alpha" });
    const beta = within(dialog).getByRole("tablist", { name: "Beta" });
    expect(tabNames(alpha)).toEqual(["One", "Two"]);
    expect(tabNames(beta)).toEqual(["Three", "Four"]);
    expect(within(dialog).getAllByRole("heading").map((heading) => heading.textContent)).toEqual(["Chat settings", "Alpha", "Beta"]);
    // A title is not a control: nothing to press but the pages.
    for (const title of within(dialog).getAllByRole("heading")) expect(title.closest("button")).toBeNull();
    expect(within(alpha).getByRole("tab", { name: "One" })).toHaveAttribute("aria-selected", "true");
    expect(within(alpha).getByRole("tab", { name: "Two" })).toHaveAttribute("aria-selected", "false");
    // The panel is named by its page, so a screen reader announces "One, tab panel".
    expect(within(dialog).getByRole("tabpanel", { name: "One" })).toHaveTextContent("One body");
    expect(within(dialog).queryByText("Two body")).not.toBeInTheDocument();
  });

  it("draws a section of one page as one item named by the section, with no title over it", async () => {
    render(<Harness sections={[ALPHA, GAMMA]} />);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("tablist", { name: "Gamma ray" })).toBeInTheDocument();
    expect(tabNames(within(dialog).getByRole("tablist", { name: "Gamma ray" }))).toEqual(["Gamma ray"]);
    expect(within(dialog).queryByRole("heading", { name: "Gamma ray" })).not.toBeInTheDocument();

    fireEvent.mouseDown(within(dialog).getByRole("tab", { name: "Gamma ray" }), { button: 0 });
    expect(await within(dialog).findByRole("tabpanel", { name: "Gamma ray" })).toHaveTextContent("Only body");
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

  it("shows a page added to a section, and a section added to the list, with no change to the frame", async () => {
    const { rerender } = render(<Harness sections={[ALPHA]} />);
    await screen.findByRole("tab", { name: "One" });
    expect(screen.queryByRole("tab", { name: "Five" })).not.toBeInTheDocument();

    rerender(<Harness sections={[{ ...ALPHA, pages: [...ALPHA.pages, page("five", "Five")] }, BETA]} />);
    const added = await screen.findByRole("tab", { name: "Five" });
    expect(screen.getByRole("tablist", { name: "Beta" })).toBeInTheDocument();
    fireEvent.mouseDown(added, { button: 0 });

    expect(await screen.findByText("Five body")).toBeInTheDocument();
    expect(screen.getByRole("tabpanel", { name: "Five" })).toBeInTheDocument();
  });

  it("opens the page it is told to, and the nearest one for an address it does not hold", async () => {
    const { unmount } = render(<Harness sections={[ALPHA, BETA]} initial="beta/four" />);
    expect(await screen.findByRole("tabpanel", { name: "Four" })).toBeInTheDocument();
    unmount();

    // A section's bare id opens its first page; an unknown section, the first page of the first section.
    const second = render(<Harness sections={[ALPHA, BETA]} initial="beta" />);
    expect(await screen.findByRole("tabpanel", { name: "Three" })).toBeInTheDocument();
    second.unmount();
    render(<Harness sections={[ALPHA, BETA]} initial="not-a-section" />);
    expect(await screen.findByRole("tabpanel", { name: "One" })).toBeInTheDocument();
  });

  it("moves through every page of every section with the arrow keys, Home and End, opening the page it lands on", async () => {
    render(<Harness sections={[ALPHA, BETA]} />);
    const one = await screen.findByRole("tab", { name: "One" });
    expect(screen.getByRole("tablist", { name: "Alpha" })).toHaveAttribute("aria-orientation", "vertical");
    one.focus();

    fireEvent.keyDown(one, { key: "ArrowDown" });
    await waitFor(() => expect(screen.getByRole("tab", { name: "Two" })).toHaveFocus());
    expect(await screen.findByRole("tabpanel", { name: "Two" })).toBeInTheDocument();

    // From the last page of one section to the first of the next: the titles are passed over.
    fireEvent.keyDown(screen.getByRole("tab", { name: "Two" }), { key: "ArrowDown" });
    await waitFor(() => expect(screen.getByRole("tab", { name: "Three" })).toHaveFocus());
    expect(await screen.findByRole("tabpanel", { name: "Three" })).toBeInTheDocument();

    fireEvent.keyDown(screen.getByRole("tab", { name: "Three" }), { key: "ArrowUp" });
    await waitFor(() => expect(screen.getByRole("tab", { name: "Two" })).toHaveFocus());

    fireEvent.keyDown(screen.getByRole("tab", { name: "Two" }), { key: "End" });
    await waitFor(() => expect(screen.getByRole("tab", { name: "Four" })).toHaveFocus());
    expect(await screen.findByRole("tabpanel", { name: "Four" })).toBeInTheDocument();

    // The ends wrap round.
    fireEvent.keyDown(screen.getByRole("tab", { name: "Four" }), { key: "ArrowDown" });
    await waitFor(() => expect(screen.getByRole("tab", { name: "One" })).toHaveFocus());

    fireEvent.keyDown(screen.getByRole("tab", { name: "One" }), { key: "Home" });
    await waitFor(() => expect(screen.getByRole("tab", { name: "One" })).toHaveFocus());
    expect(await screen.findByRole("tabpanel", { name: "One" })).toBeInTheDocument();
  });

  it("is one tab stop: only the open page takes Tab, so Tab never opens another section's page", async () => {
    render(<Harness sections={[ALPHA, BETA]} initial="alpha/two" />);
    const dialog = await screen.findByRole("dialog");
    const stops = within(dialog).getAllByRole("tab").filter((tab) => tab.tabIndex === 0);
    expect(stops.map((tab) => tab.textContent)).toEqual(["Two"]);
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
    render(<Harness sections={[ALPHA]} />);
    const dialog = await screen.findByRole("dialog");
    const last = within(dialog).getByRole("button", { name: "One control" });
    last.focus();

    fireEvent.keyDown(last, { key: "Tab" });

    expect(within(dialog).getByRole("tab", { name: "One" })).toHaveFocus();
  });

  // Left to Radix, focus lands on the tab panel, which the page's focus ring then outlines whole.
  it("puts focus on the open page's item when it opens", async () => {
    const { unmount } = render(<Harness sections={[ALPHA, BETA]} />);
    await waitFor(() => expect(screen.getByRole("tab", { name: "One" })).toHaveFocus());
    unmount();

    render(<Harness sections={[ALPHA, BETA]} initial="beta/four" />);
    await waitFor(() => expect(screen.getByRole("tab", { name: "Four" })).toHaveFocus());
  });

  // One ring, the site's own keyboard ring (the global :focus-visible outline, at its tested contrast), drawn
  // inside the item as the sidebar's rows draw it: a row on a phone scrolls sideways and would cut a ring standing
  // outside, and a heavy dark ring round the only item read as a box. The primitive's ring is turned off.
  it.each([
    ["the rail", true],
    ["a phone's row", false],
  ])("draws one focus ring on a page of %s, the site's own, inside it", async (_where, desktop) => {
    surface.desktop = desktop;
    render(<Harness sections={[ALPHA]} />);
    const tab = await screen.findByRole("tab", { name: "One" });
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

  it("is a large dialog on a desktop: the menu down a rail beside the pane, and the open page's place over its pane", async () => {
    render(<Harness sections={[ALPHA, GAMMA]} />);
    const dialog = await screen.findByRole("dialog", { name: "Chat settings" });
    expect(dialog).toHaveAttribute("data-chat-settings-layout", "rail");
    const rail = dialog.querySelector("[data-chat-settings-nav]");
    const pane = dialog.querySelector("[data-chat-settings-pane]");
    expect(rail).toContainElement(within(dialog).getByRole("tablist", { name: "Alpha" }));
    expect(rail).toContainElement(within(dialog).getByRole("heading", { name: "Chat settings" }));
    expect(pane).toContainElement(within(dialog).getByRole("tabpanel"));
    // The pane's title is the section, then the page, and its close stands beside it, before the page's controls.
    // The title is for the eye: assistive technology hears it as the tab list, the tab and the panel's name.
    const title = () => pane?.querySelector("[data-chat-settings-pane-title]");
    expect(title()).toHaveTextContent("AlphaOne");
    expect(title()).toHaveAttribute("aria-hidden", "true");
    const close = within(dialog).getByRole("button", { name: "Close" });
    expect(pane).toContainElement(close);
    expect(within(dialog).getAllByRole("button", { name: "Close" })).toHaveLength(1);

    fireEvent.mouseDown(within(dialog).getByRole("tab", { name: "Gamma ray" }), { button: 0 });
    // A section of one page is titled by its name alone.
    await waitFor(() => expect(title()).toHaveTextContent(/^Gamma ray$/));
  });

  it("is a sheet on a phone: the title and close in a row, then a row of tabs per section labelled by its title", async () => {
    surface.desktop = false;
    render(<Harness sections={[ALPHA, BETA, GAMMA]} />);
    const dialog = await screen.findByRole("dialog", { name: "Chat settings" });
    expect(dialog).toHaveAttribute("data-chat-settings-layout", "sheet");
    const alpha = within(dialog).getByRole("tablist", { name: "Alpha" });
    expect(alpha).toHaveAttribute("aria-orientation", "horizontal");
    const close = within(dialog).getByRole("button", { name: "Close" });
    // The close comes before the rows, so the keyboard meets it with the title.
    expect(close.compareDocumentPosition(alpha) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(dialog.querySelector("[data-chat-settings-pane-title]")).toBeNull();
    // Each section is a row: its title, then its tabs; a section of one page has no title.
    const rows = Array.from(dialog.querySelectorAll<HTMLElement>("[data-chat-settings-section]"));
    expect(rows.map((row) => row.querySelector("h3")?.textContent ?? null)).toEqual(["Alpha", "Beta", null]);

    // Left and right run through every page of every row.
    const two = within(alpha).getByRole("tab", { name: "Two" });
    two.focus();
    fireEvent.keyDown(two, { key: "ArrowRight" });
    await waitFor(() => expect(screen.getByRole("tab", { name: "Three" })).toHaveFocus());
    expect(await screen.findByRole("tabpanel", { name: "Three" })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("tab", { name: "Three" }), { key: "ArrowLeft" });
    await waitFor(() => expect(screen.getByRole("tab", { name: "Two" })).toHaveFocus());
    // The rows stand one under another, so down and up go on to the next page and back too.
    fireEvent.keyDown(screen.getByRole("tab", { name: "Two" }), { key: "ArrowDown" });
    await waitFor(() => expect(screen.getByRole("tab", { name: "Three" })).toHaveFocus());
    fireEvent.keyDown(screen.getByRole("tab", { name: "Three" }), { key: "ArrowUp" });
    await waitFor(() => expect(screen.getByRole("tab", { name: "Two" })).toHaveFocus());
  });

  it("lists This chat's pages, then a line saying All chats, then All chats' pages, as one list with no choice of area", async () => {
    // Frank, 2026-11-16: "no more 'all chats \ this chat' switch ... a single list with a divider showing the change".
    render(<Harness areas={[thisChat([ALPHA, GAMMA]), ALL]} initial="alpha/two" />);
    const dialog = await screen.findByRole("dialog", { name: "Chat settings" });
    expect(within(dialog).queryByRole("group", { name: "Settings for" })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("radio")).not.toBeInTheDocument();
    // Every page of both areas is in the menu, This chat's first, and the line stands between them.
    expect(within(dialog).getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["One", "Two", "Gamma ray", "Display", "Messages"]);
    const line = within(dialog).getByRole("separator", { name: "All chats" });
    const order = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(order(within(dialog).getByRole("tab", { name: "Gamma ray" }), line)).toBe(true);
    expect(order(line, within(dialog).getByRole("tab", { name: "Display" }))).toBe(true);
    // All chats is one section: its pages stand under the line with no title, and the line is no heading.
    expect(tabNames(within(dialog).getByRole("tablist", { name: "All chats" }))).toEqual(["Display", "Messages"]);
    expect(within(dialog).getAllByRole("heading").map((heading) => heading.textContent)).toEqual(["Chat settings", "Alpha"]);
    expect(dialog).toHaveAccessibleDescription("These apply to this chat only.");

    fireEvent.mouseDown(within(dialog).getByRole("tab", { name: "Display" }), { button: 0 });

    expect(await within(dialog).findByRole("tabpanel", { name: "Display" })).toHaveTextContent("Display body");
    // The page says which it edits: its title keeps the area's name, and the line under it says what it applies to.
    expect(dialog).toHaveAccessibleDescription("These apply to every chat.");
    expect(dialog.querySelector("[data-chat-settings-pane-title]")).toHaveTextContent(/^All chatsDisplay$/);
    expect(dialog).toHaveAttribute("data-chat-settings-area", "all");
    expect(dialog).toHaveAttribute("data-assist-surface", "Chat settings › All chats › Display");
  });

  it("tells apart a page both areas hold, This chat's Messages and All chats' Messages, by its place and its line", async () => {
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

  it("runs the arrow keys across the line, from This chat's last page to All chats' first and round", async () => {
    render(<Harness areas={[thisChat([ALPHA]), ALL]} initial="alpha/two" />);
    const two = await screen.findByRole("tab", { name: "Two" });
    two.focus();
    fireEvent.keyDown(two, { key: "ArrowDown" });
    await waitFor(() => expect(screen.getByRole("tab", { name: "Display" })).toHaveFocus());
    expect(await screen.findByRole("tabpanel", { name: "Display" })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("tab", { name: "Display" }), { key: "End" });
    await waitFor(() => expect(screen.getByRole("tab", { name: "Messages" })).toHaveFocus());
    fireEvent.keyDown(screen.getByRole("tab", { name: "Messages" }), { key: "ArrowDown" });
    await waitFor(() => expect(screen.getByRole("tab", { name: "One" })).toHaveFocus());
  });

  it("opens on This chat for an address that names no section", async () => {
    render(<Harness areas={[thisChat([ALPHA]), ALL]} initial="" />);
    expect(await screen.findByRole("tabpanel", { name: "One" })).toBeInTheDocument();
  });

  it("shows All chats alone under its line where there is no chat yet, and This chat alone with no line", async () => {
    const { unmount } = render(<Harness areas={[ALL]} initial="" />);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("separator", { name: "All chats" })).toBeInTheDocument();
    expect(within(dialog).getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Display", "Messages"]);
    unmount();

    render(<Harness sections={[ALPHA]} />);
    expect(within(await screen.findByRole("dialog")).queryByRole("separator")).not.toBeInTheDocument();
  });

  it("puts All chats' line between the rows on a phone, its pages in a row of their own with no label column", async () => {
    surface.desktop = false;
    render(<Harness areas={[thisChat([ALPHA, GAMMA]), ALL]} />);
    const dialog = await screen.findByRole("dialog", { name: "Chat settings" });
    const sections = dialog.querySelector("[data-chat-settings-sections]");
    expect(sections).toContainElement(within(dialog).getByRole("separator", { name: "All chats" }));
    const rows = Array.from(dialog.querySelectorAll<HTMLElement>("[data-chat-settings-section]"));
    expect(rows.map((row) => row.dataset.chatSettingsSection)).toEqual(["alpha", "gamma-ray", "all"]);
    // This chat's rows keep the label column; All chats' row, labelled by its line, spans the sheet.
    expect(rows[1].firstElementChild).toHaveAttribute("aria-hidden", "true");
    expect(rows[2].firstElementChild).toHaveAttribute("role", "tablist");
    // The line over the page says what it applies to, on a phone at the top of the pane.
    expect(dialog.querySelector("[data-chat-settings-pane] [data-chat-settings-scope]")).toHaveTextContent("These apply to this chat only.");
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
