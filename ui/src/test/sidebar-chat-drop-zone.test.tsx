/** @vitest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { SidebarChatDropZone } from "@/components/sidebar/recent-chats/SidebarChatDropZone";

describe("SidebarChatDropZone", () => {
  it("moves a foldered selection back to Recent when dropped", () => {
    const onDropChat = vi.fn();

    render(
      <SidebarChatDropZone
        draggedChatKeys={["chat-one", "chat-two"]}
        onDropChats={onDropChat}
      >
        <span>Recent</span>
      </SidebarChatDropZone>,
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
      <SidebarChatDropZone
        draggedChatKeys={[]}
        onDropChats={onDropChat}
      >
        <span>Recent</span>
      </SidebarChatDropZone>,
    );

    const dropZone = screen.getByText("Recent").parentElement as HTMLElement;
    fireEvent.dragEnter(dropZone);
    fireEvent.drop(dropZone);

    expect(dropZone).not.toHaveAttribute("data-drop-target");
    expect(onDropChat).not.toHaveBeenCalled();
  });

  it("ignores an otherwise valid drop when project organisation is disabled", () => {
    const onDropChat = vi.fn();

    render(
      <SidebarChatDropZone
        draggedChatKeys={["chat-one"]}
        disabled
        onDropChats={onDropChat}
      >
        <span>All-projects Recent</span>
      </SidebarChatDropZone>,
    );

    const dropZone = screen.getByText("All-projects Recent").parentElement as HTMLElement;
    fireEvent.dragEnter(dropZone);
    fireEvent.drop(dropZone);

    expect(dropZone).not.toHaveAttribute("data-drop-target");
    expect(onDropChat).not.toHaveBeenCalled();
  });

  it("accepts drops through a layout-neutral pinned section", () => {
    const onDropChat = vi.fn();

    render(
      <SidebarChatDropZone
        draggedChatKeys={["chat-one"]}
        contents
        onDropChats={onDropChat}
      >
        <div data-push-header>Pinned</div>
        <div>Existing pin</div>
      </SidebarChatDropZone>,
    );

    const pinnedChat = screen.getByText("Existing pin");
    const dropZone = pinnedChat.parentElement as HTMLElement;
    fireEvent.dragEnter(pinnedChat);
    expect(dropZone).toHaveAttribute("data-drop-target", "true");

    fireEvent.drop(pinnedChat);
    expect(onDropChat).toHaveBeenCalledWith(["chat-one"]);
  });
});
