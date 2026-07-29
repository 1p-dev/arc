/** @vitest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { SidebarRecentDropZone } from "@/components/sidebar/SidebarRecentDropZone";

describe("SidebarRecentDropZone", () => {
  it("moves a foldered selection back to Recent when dropped", () => {
    const onDropChat = vi.fn();

    render(
      <SidebarRecentDropZone
        draggedChatKeys={["chat-one", "chat-two"]}
        onDropChats={onDropChat}
      >
        <span>Recent</span>
      </SidebarRecentDropZone>,
    );

    const dropZone = screen.getByText("Recent").parentElement as HTMLElement;
    fireEvent.dragEnter(dropZone);
    expect(dropZone).toHaveAttribute("data-drop-target", "true");

    fireEvent.drop(dropZone);
    expect(onDropChat).toHaveBeenCalledWith(["chat-one", "chat-two"]);
    expect(dropZone).not.toHaveAttribute("data-drop-target");
  });

  it("ignores a chat that is already in Recent", () => {
    const onDropChat = vi.fn();

    render(
      <SidebarRecentDropZone
        draggedChatKeys={[]}
        onDropChats={onDropChat}
      >
        <span>Recent</span>
      </SidebarRecentDropZone>,
    );

    const dropZone = screen.getByText("Recent").parentElement as HTMLElement;
    fireEvent.dragEnter(dropZone);
    fireEvent.drop(dropZone);

    expect(dropZone).not.toHaveAttribute("data-drop-target");
    expect(onDropChat).not.toHaveBeenCalled();
  });
});
