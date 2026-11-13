/** @vitest-environment jsdom */

// The frame of the "Chat settings" modal (private-repo/1p/plans/session-compaction-strategies/
// sections/08-the-session-modal.md): the dialog, a strip of tabs drawn from a list, and the contract a
// tab is given. The tabs here are placeholders; no real tab is needed to prove the frame.

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { lazy, useState, type ComponentType } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatSettingsDialog } from "@/components/chat-settings/ChatSettingsDialog";
import { rememberChatSettingsOpener } from "@/components/chat-settings/chat-settings-opener";
import type { ChatSettingsTab, ChatSettingsTabProps } from "@/components/chat-settings/contract";

const CHAT = { sessionKey: "agent:main:thread-1", readOnly: false };

const seen = vi.hoisted(() => ({ props: [] as unknown[] }));

function placeholderTab({ label }: { label: string }): ComponentType<ChatSettingsTabProps> {
  return function PlaceholderTab(props: ChatSettingsTabProps) {
    seen.props.push(props);
    return (
      <div>
        <p>{label} body</p>
        <button type="button">{label} control</button>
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

  it("moves between tabs with the arrow keys, Home and End, and opens the one it lands on", async () => {
    render(<Harness tabs={[ALPHA, BETA, GAMMA]} />);
    const alpha = await screen.findByRole("tab", { name: "Alpha" });
    alpha.focus();

    fireEvent.keyDown(alpha, { key: "ArrowRight" });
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
  it("traps focus: Tab from the last control goes back to the strip, not out of the dialog", async () => {
    render(<Harness tabs={[ALPHA]} />);
    const dialog = await screen.findByRole("dialog");
    const close = within(dialog).getByRole("button", { name: "Close" });
    close.focus();

    fireEvent.keyDown(close, { key: "Tab" });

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

  // The strip scrolls sideways, so a ring outside a tab is cut. One ring, inside the tab: the primitive's
  // `outline-none` leaves the page's outline transparent, and the inset ring is the only one drawn.
  it("draws one focus ring on the open tab, inside it", async () => {
    render(<Harness tabs={[ALPHA]} />);
    const tab = await screen.findByRole("tab", { name: "Alpha" });
    const classes = tab.className.split(/\s+/);
    expect(classes).toContain("focus-visible:outline-none");
    expect(classes).toContain("focus-visible:ring-2");
    expect(classes).toContain("focus-visible:ring-inset");
    expect(classes).toContain("focus-visible:ring-offset-0");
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

  it("draws nothing when no tab is in the list", () => {
    render(<Harness tabs={[]} initial="alpha" />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
