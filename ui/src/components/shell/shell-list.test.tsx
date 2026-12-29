/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import { useEffect, useState, type ReactNode } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SidebarFrame, type SidebarFrameProps } from "@/components/sidebar/SidebarFrame";
import { SidebarCollapseProvider, useSidebarCollapse } from "@/contexts/SidebarCollapseContext";
import { ShellListProvider, useShellList, type ShellPageList } from "./shell-list";

/**
 * The frame's two places: the app rail's, and the one for this page's list. The chat list is the second's standing
 * content and is mounted once, whatever a page asks for. What a rail in its place changes is in sidebar-frame-rail.test.tsx.
 */

let chatListMounts = 0;

function ChatList() {
  useEffect(() => {
    chatListMounts += 1;
  }, []);
  return <div data-testid="chat-list">chats</div>;
}

function Frame({ rail }: Pick<SidebarFrameProps, "rail">) {
  const { hidden } = useSidebarCollapse();
  return (
    <SidebarFrame rail={rail} hidden={hidden} onClickCapture={() => {}}>
      <ChatList />
    </SidebarFrame>
  );
}

function Page({ list }: { list?: "none" | ShellPageList }) {
  return <main>{useShellList(list)}</main>;
}

/** A page whose list holds state of the page's own. */
function CountingPage({ width = 400 }: { width?: number | string }) {
  const [count, setCount] = useState(0);
  const list = useShellList({
    width,
    content: <button type="button" onClick={() => setCount((n) => n + 1)}>entry {count}</button>,
  });
  return <main>{list}<output>{count}</output></main>;
}

const shell = (page: ReactNode) => (
  <MemoryRouter>
    <SidebarCollapseProvider>
      <ShellListProvider>
        <Frame />
        {page}
      </ShellListProvider>
    </SidebarCollapseProvider>
  </MemoryRouter>
);

const aside = () => document.querySelector<HTMLElement>("aside[data-sidebar-navigation-scope]")!;
const chatListSlot = () => screen.getByTestId("chat-list").closest("[data-shell-chat-list]")!;
const seam = () => screen.queryByRole("separator", { name: "Resize the sidebar" });

beforeEach(() => {
  localStorage.clear();
  chatListMounts = 0;
});
afterEach(cleanup);

describe("the place for this page's list", () => {
  it("holds the chat list for a page that says nothing, at the person's width with the seam", () => {
    render(shell(<Page />));
    expect(aside().contains(screen.getByTestId("chat-list"))).toBe(true);
    expect(chatListSlot()).toHaveClass("contents");
    expect(aside().style.width).toBe("320px");
    expect(aside()).toHaveClass("md:flex");
    expect(seam()).not.toBeNull();
    expect(document.querySelector("[data-shell-page-list]")).toBeNull();
  });

  it("takes no room for a page with no list, and gives the same chat list back after it", () => {
    const { rerender } = render(shell(<Page key="a" list="none" />));
    const list = screen.getByTestId("chat-list");
    // Off the page and out of the tab order, where a hidden list waits, and the icon has nothing to do.
    expect(aside()).toHaveClass("absolute", "-translate-x-full");
    expect(aside()).toHaveAttribute("inert");
    expect(screen.getByRole("button", { name: "Show sidebar" })).toBeDisabled();

    rerender(shell(<Page key="b" />));
    expect(aside()).toHaveClass("relative");
    expect(aside()).not.toHaveAttribute("inert");
    expect(screen.getByRole("button", { name: "Hide sidebar" })).toBeEnabled();
    expect(screen.getByTestId("chat-list")).toBe(list);
    expect(chatListMounts).toBe(1);
  });

  it("holds a page's own list at the width it asks for, with the page's own state in it", () => {
    const { rerender } = render(shell(<CountingPage width="36%" key="a" />));
    const list = screen.getByTestId("chat-list");
    const entry = screen.getByRole("button", { name: "entry 0" });
    expect(aside().contains(entry)).toBe(true);
    expect(aside().style.width).toBe("36%");
    // The chat list steps aside without unmounting, and its dragged width is not the page's to change.
    expect(chatListSlot()).toHaveClass("hidden");
    expect(seam()).toBeNull();

    fireEvent.click(entry);
    expect(screen.getByRole("button", { name: "entry 1" })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("1");

    rerender(shell(<Page key="b" />));
    expect(screen.queryByRole("button", { name: /^entry/ })).toBeNull();
    expect(aside().style.width).toBe("320px");
    expect(chatListSlot()).toHaveClass("contents");
    expect(screen.getByTestId("chat-list")).toBe(list);
    expect(chatListMounts).toBe(1);
  });

  it("goes from one page's list straight to the next page's, and follows a changed width", () => {
    const { rerender } = render(shell(<CountingPage key="a" width={400} />));
    rerender(shell(<CountingPage key="a" width={420} />));
    expect(aside().style.width).toBe("420px");
    rerender(shell(<Page key="b" list={{ width: 500, content: <p>other list</p> }} />));
    expect(aside().contains(screen.getByText("other list"))).toBe(true);
    expect(aside().style.width).toBe("500px");
    expect(chatListSlot()).toHaveClass("hidden");
  });

  it("hides a page's own list from the icon as it hides the chat list", () => {
    render(shell(<CountingPage />));
    fireEvent.click(screen.getByRole("button", { name: "Hide sidebar" }));
    expect(aside()).toHaveAttribute("data-sidebar-state", "hidden");
    expect(aside()).toHaveAttribute("inert");
    expect(aside().contains(screen.getByText("entry 0"))).toBe(true);
  });

  it("draws nothing of a page's list where there is no frame", () => {
    render(<CountingPage />);
    expect(screen.queryByText("entry 0")).toBeNull();
  });

  it("is given by the app's layout", () => {
    const layout = readFileSync("src/components/Layout.tsx", "utf8");
    expect(layout).toContain("<ShellListProvider><AppShellWithCollapse /></ShellListProvider>");
    const withCollapse = layout.slice(
      layout.indexOf("function AppShellWithCollapse()"),
      layout.indexOf("function AppShellLayout()"),
    );
    expect(withCollapse).toMatch(/<SidebarCollapseProvider\b[^>]*>\s*<AppShellLayout \/>\s*<\/SidebarCollapseProvider>/);
  });
});

it("has no place for a rail while there is none", () => {
  render(shell(<Page />));
  expect(document.querySelector("[data-shell-rail-place]")).toBeNull();
});
