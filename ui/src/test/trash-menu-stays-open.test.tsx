import {
  AssistantRuntimeProvider,
  ComposerPrimitive,
  useExternalStoreRuntime,
  type ThreadMessageLike,
} from "@assistant-ui/react";
/** @vitest-environment jsdom */
// Opening the Trash menu while the chat composer mounts (lazy-loaded `/` or chat switch) must not
// let the composer's mount autofocus steal focus and snap the menu shut. Covers both the Compact
// Sidebar Popover menu (`TrashIconContextMenu`) and the App Rail DropdownMenu (`AppRailActions`).
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Trash2 } from "lucide-react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppRailActions } from "@/components/app-rail/AppRailActions";
import { ComposerTextInput } from "@/components/assistant-ui/thread/composer-input";
import { TrashIconContextMenu } from "@/components/TrashIconContextMenu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { isModalOpen } from "@/lib/modal-open";

const identity = (message: ThreadMessageLike) => message;

function LazyComposer({ show }: { show: boolean }) {
  const runtime = useExternalStoreRuntime<ThreadMessageLike>({
    messages: [],
    isRunning: false,
    convertMessage: identity,
    onNew: async () => {},
  });
  if (!show) return null;
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ComposerPrimitive.Root>
        <ComposerTextInput placeholder="Write to Mai" autoFocus />
      </ComposerPrimitive.Root>
    </AssistantRuntimeProvider>
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Trash menu stays open when the chat composer mounts", () => {
  it("keeps TrashIconContextMenu open when ComposerTextInput mounts with autoFocus afterwards", async () => {
    const onEmpty = vi.fn();
    const view = render(
      <>
        <TrashIconContextMenu onEmpty={onEmpty}>
          <button type="button" aria-label="Trash, 2 chats">
            Trash
          </button>
        </TrashIconContextMenu>
        <LazyComposer show={false} />
      </>,
    );

    fireEvent.contextMenu(screen.getByRole("button", { name: "Trash, 2 chats" }));
    const item = await screen.findByRole("menuitem", { name: "Empty Trash now" });
    expect(item).toBeVisible();
    expect(isModalOpen()).toBe(true);

    // Simulate lazy-loaded chat page finishing load while the Trash menu is open.
    view.rerender(
      <>
        <TrashIconContextMenu onEmpty={onEmpty}>
          <button type="button" aria-label="Trash, 2 chats">
            Trash
          </button>
        </TrashIconContextMenu>
        <LazyComposer show />
      </>,
    );

    const composer = screen.getByPlaceholderText("Write to Mai");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByRole("menuitem", { name: "Empty Trash now" })).toBeInTheDocument();
    expect(document.activeElement).not.toBe(composer);

    fireEvent.click(screen.getByRole("menuitem", { name: "Empty Trash now" }));
    expect(onEmpty).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(isModalOpen()).toBe(false));
  });

  it("holds modal-open for AppRailActions' modal dropdown menu so mount autofocus stands down", async () => {
    const onEmpty = vi.fn();
    const actions = [
      { key: "empty-trash", label: "Empty Trash now", icon: Trash2, destructive: true, onSelect: onEmpty },
    ];
    const view = render(
      <>
        <AppRailActions actions={actions}>
          <button type="button" aria-label="Trash, 2 chats">
            Trash
          </button>
        </AppRailActions>
        <LazyComposer show={false} />
      </>,
    );

    fireEvent.contextMenu(screen.getByRole("button", { name: "Trash, 2 chats" }));
    expect(await screen.findByRole("menuitem", { name: "Empty Trash now" })).toBeVisible();
    expect(isModalOpen()).toBe(true);

    view.rerender(
      <>
        <AppRailActions actions={actions}>
          <button type="button" aria-label="Trash, 2 chats">
            Trash
          </button>
        </AppRailActions>
        <LazyComposer show />
      </>,
    );

    const composer = screen.getByPlaceholderText("Write to Mai");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByRole("menuitem", { name: "Empty Trash now" })).toBeInTheDocument();
    expect(document.activeElement).not.toBe(composer);

    fireEvent.click(screen.getByRole("menuitem", { name: "Empty Trash now" }));
    expect(onEmpty).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(isModalOpen()).toBe(false));
  });

  it("still focuses the composer on mount when no menu is open, and does not steal focus when a menu closes", async () => {
    const onEmpty = vi.fn();
    render(
      <>
        <button type="button">Other control</button>
        <TrashIconContextMenu onEmpty={onEmpty}>
          <button type="button" aria-label="Trash, 2 chats">
            Trash
          </button>
        </TrashIconContextMenu>
        <LazyComposer show />
      </>,
    );

    const composer = screen.getByPlaceholderText("Write to Mai");
    await waitFor(() => expect(document.activeElement).toBe(composer));

    const other = screen.getByRole("button", { name: "Other control" });
    act(() => other.focus());
    fireEvent.contextMenu(screen.getByRole("button", { name: "Trash, 2 chats" }));
    const item = await screen.findByRole("menuitem", { name: "Empty Trash now" });
    fireEvent.keyDown(item, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menuitem", { name: "Empty Trash now" })).toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(document.activeElement).not.toBe(composer);
  });

  it("does not hold modal-open for non-modal hover dropdown menus", async () => {
    render(
      <DropdownMenu open modal={false}>
        <DropdownMenuTrigger asChild>
          <button type="button">Hover trigger</button>
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem>Page one</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    expect(await screen.findByRole("menuitem", { name: "Page one" })).toBeVisible();
    expect(isModalOpen()).toBe(false);
  });
});
