/** @vitest-environment jsdom */

import { act, fireEvent, render, screen } from "@testing-library/react";
import { forwardRef, type MouseEventHandler, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

const contextMenuState = vi.hoisted(() => ({
  onOpenChange: undefined as ((open: boolean) => void) | undefined,
}));

vi.mock("@/components/ui/context-menu", () => ({
  ContextMenu: ({
    children,
    onOpenChange,
  }: {
    children: ReactNode;
    onOpenChange?: (open: boolean) => void;
  }) => {
    contextMenuState.onOpenChange = onOpenChange;
    return <>{children}</>;
  },
  ContextMenuTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  ContextMenuContent: ({
    children,
    className,
  }: {
    children: ReactNode;
    className?: string;
  }) => <div data-testid="context-menu-content" className={className}>{children}</div>,
  ContextMenuItem: forwardRef<HTMLButtonElement, {
    children?: ReactNode;
    onClick?: MouseEventHandler<HTMLButtonElement>;
  }>(({ children, onClick }, ref) => <button ref={ref} onClick={onClick}>{children}</button>),
  ContextMenuCheckboxItem: ({
    children,
    onClick,
  }: {
    children: ReactNode;
    onClick?: MouseEventHandler<HTMLButtonElement>;
  }) => <button onClick={onClick}>{children}</button>,
  ContextMenuSeparator: () => <hr />,
  ContextMenuSub: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ContextMenuSubTrigger: ({ children }: { children: ReactNode }) => <button>{children}</button>,
  ContextMenuSubContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

import { RowActionsContextMenu } from "@/components/RowActionsMenu";

describe("RowActionsContextMenu", () => {
  it("ignores a mobile touch cancellation until the menu has actually opened", () => {
    const onOpenChange = vi.fn();

    render(
      <RowActionsContextMenu
        items={[{ key: "pin", label: "Pin", onSelect: vi.fn() }]}
        onOpenChange={onOpenChange}
      >
        <button>Chat row</button>
      </RowActionsContextMenu>,
    );

    act(() => contextMenuState.onOpenChange?.(false));
    expect(onOpenChange).not.toHaveBeenCalled();

    act(() => contextMenuState.onOpenChange?.(true));
    act(() => contextMenuState.onOpenChange?.(true));
    act(() => contextMenuState.onOpenChange?.(false));

    expect(onOpenChange.mock.calls).toEqual([[true], [false]]);
  });

  it("lets a custom submenu close the parent menu after selection", () => {
    const onOpenChange = vi.fn();

    render(
      <RowActionsContextMenu
        items={[{
          key: "folder",
          label: "Move to folder",
          submenu: (closeMenu) => <button onClick={closeMenu}>Work</button>,
        }]}
        onOpenChange={onOpenChange}
      >
        <button>Chat row</button>
      </RowActionsContextMenu>,
    );

    act(() => contextMenuState.onOpenChange?.(true));
    fireEvent.click(screen.getByRole("button", { name: "Work" }));

    expect(onOpenChange.mock.calls).toEqual([[true], [false]]);
  });

  it("accepts a wider menu class for longer actions", () => {
    render(
      <RowActionsContextMenu
        items={[{ key: "project", label: "Move to project", onSelect: vi.fn() }]}
        contentClassName="w-52"
      >
        <button>Chat row</button>
      </RowActionsContextMenu>,
    );

    expect(screen.getByTestId("context-menu-content")).toHaveClass("w-52");
  });
});
