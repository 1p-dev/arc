/** @vitest-environment jsdom */

import { act, render } from "@testing-library/react";
import type { MouseEventHandler, ReactNode } from "react";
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
  ContextMenuContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ContextMenuItem: ({
    children,
    onClick,
  }: {
    children: ReactNode;
    onClick?: MouseEventHandler<HTMLButtonElement>;
  }) => <button onClick={onClick}>{children}</button>,
  ContextMenuCheckboxItem: ({
    children,
    onClick,
  }: {
    children: ReactNode;
    onClick?: MouseEventHandler<HTMLButtonElement>;
  }) => <button onClick={onClick}>{children}</button>,
  ContextMenuSeparator: () => <hr />,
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
});
