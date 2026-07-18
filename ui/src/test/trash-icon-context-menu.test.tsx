/** @vitest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/components/ui/popover", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  const OpenContext = React.createContext(false);
  return {
    Popover: ({ children, open }: { children: ReactNode; open: boolean }) => (
      <OpenContext.Provider value={open}>{children}</OpenContext.Provider>
    ),
    PopoverAnchor: ({ children }: { children: ReactNode }) => <>{children}</>,
    PopoverContent: ({
      arrow,
      children,
      side,
    }: {
      arrow?: boolean;
      children: ReactNode;
      side?: string;
    }) => React.useContext(OpenContext) ? (
      <div data-testid="trash-popup" data-side={side} data-arrow={String(arrow)}>
        {children}
      </div>
    ) : null,
  };
});

import { TrashIconContextMenu } from "@/components/TrashIconContextMenu";

describe("TrashIconContextMenu", () => {
  it("opens above an expanded sidebar icon and to the right of a collapsed rail icon", () => {
    const onEmpty = vi.fn();
    const { rerender } = render(
      <TrashIconContextMenu onEmpty={onEmpty}>
        <button type="button">Trash</button>
      </TrashIconContextMenu>,
    );

    expect(screen.queryByTestId("trash-popup")).not.toBeInTheDocument();
    fireEvent.contextMenu(screen.getByRole("button", { name: "Trash" }));
    expect(screen.getByTestId("trash-popup")).toHaveAttribute("data-side", "top");
    expect(screen.getByTestId("trash-popup")).toHaveAttribute("data-arrow", "true");
    fireEvent.click(screen.getByRole("menuitem", { name: "Empty Trash now" }));
    expect(onEmpty).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("trash-popup")).not.toBeInTheDocument();

    fireEvent.keyDown(screen.getByRole("button", { name: "Trash" }), {
      key: "F10",
      shiftKey: true,
    });
    expect(screen.getByTestId("trash-popup")).toHaveAttribute("data-side", "top");
    fireEvent.click(screen.getByRole("menuitem", { name: "Empty Trash now" }));
    expect(onEmpty).toHaveBeenCalledTimes(2);

    rerender(
      <TrashIconContextMenu collapsed onEmpty={onEmpty}>
        <button type="button">Trash</button>
      </TrashIconContextMenu>,
    );
    fireEvent.contextMenu(screen.getByRole("button", { name: "Trash" }));
    expect(screen.getByTestId("trash-popup")).toHaveAttribute("data-side", "right");
  });
});
