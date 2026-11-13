/** @vitest-environment jsdom */

// The frame of the "Chat settings" modal (private-repo/1p/plans/session-compaction-strategies/
// sections/08-the-session-modal.md): the dialog, the tabs drawn from a list, and the contract a tab is given.
// On a desktop the tabs run down a rail and the open tab's name heads its pane; on a phone the frame is a
// sheet with the tabs in a strip under its title (frame-layout.ts). The tabs here are placeholders; no real
// tab is needed to prove the frame. Sizes and boxes are measured in a browser (e2e/chat-settings-layout.spec.ts).

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { lazy, useState, type ComponentType } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatSettingsDialog } from "@/components/chat-settings/ChatSettingsDialog";
import { rememberChatSettingsOpener } from "@/components/chat-settings/chat-settings-opener";
import type { ChatSettingsTab, ChatSettingsTabProps } from "@/components/chat-settings/contract";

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

function placeholderTab({ label }: { label: string }): ComponentType<ChatSettingsTabProps> {
  return function PlaceholderTab(props: ChatSettingsTabProps) {
    seen.props.push(props);
    // State of the tab's own, so a test can see whether the tab was mounted again.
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

function entry(id: string, label: string, over: Partial<ChatSettingsTab> = {}): ChatSettingsTab {
  return { id, label, component: placeholderTab({ label }), appliesTo: () => true, ...over };
}

const ALPHA = entry("alpha", "Alpha");
const BETA = entry("beta", "Beta");
const GAMMA = entry("gamma-ray", "Gamma ray");

function Harness({
  tabs,
  initial = "alpha",
  chat = CHAT,
  onClose = () => {},
}: {
  tabs: readonly ChatSettingsTab[];
  initial?: string;
  chat?: { sessionKey: string; readOnly: boolean };
  onClose?: () => void;
}) {
  const [active, setActive] = useState(initial);
  return (
    <ChatSettingsDialog
      chat={chat}
      tabs={tabs}
      open
      activeTabId={active}
      onSelectTab={setActive}
      onClose={onClose}
    />
  );
}

afterEach(() => {
  cleanup();
  seen.props.length = 0;
  surface.desktop = true;
  rememberChatSettingsOpener(null);
});

describe("the chat settings frame", () => {
  it("is a dialog named Chat settings, with a labelled strip of tabs and the open tab's panel named by its tab", async () => {
    render(<Harness tabs={[ALPHA, BETA]} />);

    const dialog = await screen.findByRole("dialog", { name: "Chat settings" });
    expect(dialog).toHaveAccessibleDescription("These apply to this chat only.");
    const strip = within(dialog).getByRole("tablist", { name: "Chat settings sections" });
    const tabs = within(strip).getAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent)).toEqual(["Alpha", "Beta"]);
    expect(tabs[0]).toHaveAttribute("aria-selected", "true");
    expect(tabs[1]).toHaveAttribute("aria-selected", "false");
    // The panel is named by its tab, so a screen reader announces "Alpha, tab panel".
    expect(within(dialog).getByRole("tabpanel", { name: "Alpha" })).toHaveTextContent("Alpha body");
    expect(within(dialog).queryByText("Beta body")).not.toBeInTheDocument();
  });

  it("marks itself for the site assistant with the tab on screen, so the assistant knows where the person is", async () => {
    render(<Harness tabs={[ALPHA, BETA]} />);
    const dialog = await screen.findByRole("dialog", { name: "Chat settings" });
    expect(dialog).toHaveAttribute("data-assist-surface", "Chat settings › Alpha");

    fireEvent.mouseDown(within(dialog).getByRole("tab", { name: "Beta" }), { button: 0 });

    await waitFor(() => expect(dialog).toHaveAttribute("data-assist-surface", "Chat settings › Beta"));
  });

  it("gives the open tab the chat's session key and whether it is read-only, and nothing else", async () => {
    render(<Harness tabs={[ALPHA]} chat={{ sessionKey: "agent:scout:thread-9", readOnly: true }} />);
    await screen.findByText("Alpha body");

    expect(seen.props.length).toBeGreaterThan(0);
    for (const props of seen.props) {
      expect(props).toEqual({ sessionKey: "agent:scout:thread-9", readOnly: true });
    }
  });

  it("shows a tab added to the list with no change to the frame", async () => {
    const { rerender } = render(<Harness tabs={[ALPHA]} />);
    await screen.findByRole("tab", { name: "Alpha" });
    expect(screen.queryByRole("tab", { name: "Gamma ray" })).not.toBeInTheDocument();

    rerender(<Harness tabs={[ALPHA, GAMMA]} />);
    const added = await screen.findByRole("tab", { name: "Gamma ray" });
    fireEvent.mouseDown(added, { button: 0 });

    expect(await screen.findByText("Gamma ray body")).toBeInTheDocument();
    expect(screen.getByRole("tabpanel", { name: "Gamma ray" })).toBeInTheDocument();
  });

  it("opens the tab it is told to, and the first tab when that one is not in the list", async () => {
    const { unmount } = render(<Harness tabs={[ALPHA, BETA]} initial="beta" />);
    expect(await screen.findByRole("tabpanel", { name: "Beta" })).toBeInTheDocument();
    unmount();

    render(<Harness tabs={[ALPHA, BETA]} initial="not-a-tab" />);
    expect(await screen.findByRole("tabpanel", { name: "Alpha" })).toBeInTheDocument();
  });

  it("moves down the rail with the arrow keys, Home and End, and opens the tab it lands on", async () => {
    render(<Harness tabs={[ALPHA, BETA, GAMMA]} />);
    const alpha = await screen.findByRole("tab", { name: "Alpha" });
    expect(screen.getByRole("tablist")).toHaveAttribute("aria-orientation", "vertical");
    alpha.focus();

    fireEvent.keyDown(alpha, { key: "ArrowDown" });
    await waitFor(() => expect(screen.getByRole("tab", { name: "Beta" })).toHaveFocus());
    expect(await screen.findByRole("tabpanel", { name: "Beta" })).toBeInTheDocument();

    fireEvent.keyDown(screen.getByRole("tab", { name: "Beta" }), { key: "End" });
    await waitFor(() => expect(screen.getByRole("tab", { name: "Gamma ray" })).toHaveFocus());
    expect(await screen.findByRole("tabpanel", { name: "Gamma ray" })).toBeInTheDocument();

    fireEvent.keyDown(screen.getByRole("tab", { name: "Gamma ray" }), { key: "Home" });
    await waitFor(() => expect(screen.getByRole("tab", { name: "Alpha" })).toHaveFocus());
    expect(await screen.findByRole("tabpanel", { name: "Alpha" })).toBeInTheDocument();
  });

  it("closes on Escape", async () => {
    const onClose = vi.fn();
    render(<Harness tabs={[ALPHA]} onClose={onClose} />);
    const dialog = await screen.findByRole("dialog");

    fireEvent.keyDown(dialog, { key: "Escape" });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes from its close button", async () => {
    const onClose = vi.fn();
    render(<Harness tabs={[ALPHA]} onClose={onClose} />);

    fireEvent.click(await screen.findByRole("button", { name: "Close" }));

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // Radix's focus scope loops Tab at the dialog's last control. Shift+Tab and the focus guards need a
  // real keyboard, which the browser pass covers and jsdom cannot.
  it("traps focus: Tab from the last control goes back to the tabs, not out of the dialog", async () => {
    render(<Harness tabs={[ALPHA]} />);
    const dialog = await screen.findByRole("dialog");
    const last = within(dialog).getByRole("button", { name: "Alpha control" });
    last.focus();

    fireEvent.keyDown(last, { key: "Tab" });

    expect(within(dialog).getByRole("tab", { name: "Alpha" })).toHaveFocus();
  });

  // Left to Radix, focus lands on the tab panel, which the page's focus ring then outlines whole.
  it("puts focus on the open tab when it opens", async () => {
    const { unmount } = render(<Harness tabs={[ALPHA, BETA]} />);
    await waitFor(() => expect(screen.getByRole("tab", { name: "Alpha" })).toHaveFocus());
    unmount();

    render(<Harness tabs={[ALPHA, BETA]} initial="beta" />);
    await waitFor(() => expect(screen.getByRole("tab", { name: "Beta" })).toHaveFocus());
  });

  // One ring, the site's own keyboard ring (the global :focus-visible outline, at its tested contrast), drawn
  // inside the tab as the sidebar's rows draw it: the strip on a phone scrolls sideways and would cut a ring
  // standing outside, and a heavy dark ring round the only tab read as a box. The primitive's ring is turned off.
  it.each([
    ["the rail", true],
    ["the phone's strip", false],
  ])("draws one focus ring on a tab of %s, the site's own, inside it", async (_where, desktop) => {
    surface.desktop = desktop;
    render(<Harness tabs={[ALPHA]} />);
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
            tabs={[ALPHA]}
            open={open}
            activeTabId="alpha"
            onSelectTab={() => {}}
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

  it("waits for a lazy tab and says so while it loads", async () => {
    let release: (tab: ComponentType<ChatSettingsTabProps>) => void = () => {};
    const Slow = lazy(
      () => new Promise<{ default: ComponentType<ChatSettingsTabProps> }>((resolve) => {
        release = (component) => resolve({ default: component });
      }),
    );
    render(<Harness tabs={[entry("slow", "Slow tab", { component: Slow })]} initial="slow" />);

    expect(await screen.findByRole("status")).toHaveTextContent("Loading slow tab…");

    release(placeholderTab({ label: "Slow" }));
    expect(await screen.findByText("Slow body")).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("is a large dialog on a desktop: the tabs down a rail beside the pane, and the open tab's name over its pane", async () => {
    render(<Harness tabs={[ALPHA, BETA]} />);
    const dialog = await screen.findByRole("dialog", { name: "Chat settings" });
    expect(dialog).toHaveAttribute("data-chat-settings-layout", "rail");
    const rail = dialog.querySelector("[data-chat-settings-nav]");
    const pane = dialog.querySelector("[data-chat-settings-pane]");
    expect(rail).toContainElement(within(dialog).getByRole("tablist"));
    expect(rail).toContainElement(within(dialog).getByRole("heading", { name: "Chat settings" }));
    expect(pane).toContainElement(within(dialog).getByRole("tabpanel"));
    // The pane's title is the open tab's name, and its close stands beside it, before the tab's own controls. The
    // title is for the eye: assistive technology hears the name as the tab and the panel's, so it is no heading.
    const title = () => pane?.querySelector("[data-chat-settings-pane-title]");
    expect(title()).toHaveTextContent("Alpha");
    expect(title()).toHaveAttribute("aria-hidden", "true");
    expect(within(dialog).getAllByRole("heading").map((heading) => heading.textContent)).toEqual(["Chat settings"]);
    const close = within(dialog).getByRole("button", { name: "Close" });
    expect(pane).toContainElement(close);
    expect(within(dialog).getAllByRole("button", { name: "Close" })).toHaveLength(1);

    fireEvent.mouseDown(within(dialog).getByRole("tab", { name: "Beta" }), { button: 0 });
    await waitFor(() => expect(title()).toHaveTextContent("Beta"));
  });

  it("is a sheet on a phone: the title and close in a row, the tabs in a strip under them, no title over the pane", async () => {
    surface.desktop = false;
    render(<Harness tabs={[ALPHA, BETA]} />);
    const dialog = await screen.findByRole("dialog", { name: "Chat settings" });
    expect(dialog).toHaveAttribute("data-chat-settings-layout", "sheet");
    const strip = within(dialog).getByRole("tablist", { name: "Chat settings sections" });
    expect(strip).toHaveAttribute("aria-orientation", "horizontal");
    const close = within(dialog).getByRole("button", { name: "Close" });
    // The close comes before the strip, so the keyboard meets it with the title.
    expect(close.compareDocumentPosition(strip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(dialog.querySelector("[data-chat-settings-pane-title]")).toBeNull();

    const alpha = within(strip).getByRole("tab", { name: "Alpha" });
    alpha.focus();
    fireEvent.keyDown(alpha, { key: "ArrowRight" });
    await waitFor(() => expect(within(strip).getByRole("tab", { name: "Beta" })).toHaveFocus());
    expect(await screen.findByRole("tabpanel", { name: "Beta" })).toBeInTheDocument();
  });

  it("keeps the open tab mounted when the window crosses between a desktop and a phone", async () => {
    const { rerender } = render(<Harness tabs={[ALPHA]} />);
    fireEvent.click(await screen.findByRole("button", { name: "Alpha control" }));
    expect(document.querySelector("[data-presses]")).toHaveTextContent("1");

    surface.desktop = false;
    rerender(<Harness tabs={[ALPHA]} />);

    expect(await screen.findByRole("dialog")).toHaveAttribute("data-chat-settings-layout", "sheet");
    expect(document.querySelector("[data-presses]")).toHaveTextContent("1");
  });

  it("draws nothing when no tab is in the list", () => {
    render(<Harness tabs={[]} initial="alpha" />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
