/** @vitest-environment jsdom */
// Fault 3 of the second live check (mai at e09c68255, planning/ui-cards/lanes/live-check-2.md): a reply that
// started while the full-screen viewer was open took focus to the composer (assistant-ui's run-start focus), and
// the next Esc stopped the reply and left the viewer open; the agent never acted on the report that had woken it.
// The viewer owns Esc and focus while it is open: Esc is caught before anything in the thread sees it, focus that
// leaves the viewer is brought back, and the composer reads one "modal open" signal before it takes focus on a run
// start or stops a reply on Esc. Drawn with a real assistant-ui runtime, the composer's own text input and a card
// picture that opens the real viewer.
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AssistantRuntimeProvider, ComposerPrimitive, useExternalStoreRuntime, type ThreadMessageLike } from "@assistant-ui/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComposerTextInput } from "@/components/assistant-ui/thread/composer-input";
import Card from "@/components/ui-cards/components/Card";
import Image from "@/components/ui-cards/components/Image";
import { host } from "@/components/ui-cards/components/test-host";
import { holdModal } from "@/lib/modal-open";

const identity = (message: ThreadMessageLike) => message;

function Chat({ running, onCancel }: { running: boolean; onCancel: () => void }) {
  const runtime = useExternalStoreRuntime<ThreadMessageLike>({ messages: [], isRunning: running, convertMessage: identity, onNew: async () => {}, onCancel: async () => onCancel() });
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <button type="button">Elsewhere</button>
      <Card {...host()}>
        <Image {...host({ id: "room" })} url="https://images.example.com/room.png" description="The room" variant="smallFeature" />
        <Image {...host({ id: "view" })} url="https://images.example.com/view.png" description="The view" variant="smallFeature" />
      </Card>
      <ComposerPrimitive.Root>
        {/* As composer.tsx draws it on a desktop: autofocus on. */}
        <ComposerTextInput placeholder="Write to Mai" autoFocus />
      </ComposerPrimitive.Root>
    </AssistantRuntimeProvider>
  );
}

const composer = () => screen.getByPlaceholderText("Write to Mai");

async function openViewer() {
  const picture = screen.getByRole("button", { name: "View picture: The room" });
  act(() => picture.focus());
  fireEvent.click(picture);
  const dialog = await screen.findByRole("dialog");
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close" })));
  return { dialog, picture };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the viewer owns Esc and focus while it is open", () => {
  it("control: with no viewer open, Esc in the composer stops the reply and a run start focuses the composer", async () => {
    const onCancel = vi.fn();
    const view = render(<Chat running={false} onCancel={onCancel} />);
    act(() => (screen.getByRole("button", { name: "Elsewhere" }) as HTMLElement).focus());
    view.rerender(<Chat running onCancel={onCancel} />);
    await waitFor(() => expect(document.activeElement).toBe(composer()));
    fireEvent.keyDown(composer(), { key: "Escape" });
    await waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
  });

  it("Esc with the viewer open closes the viewer and never reaches the stop handler, wherever focus was put", async () => {
    const onCancel = vi.fn();
    render(<Chat running onCancel={onCancel} />);
    const { picture } = await openViewer();

    // Where the live run had put focus: the composer. Esc there belongs to the viewer.
    fireEvent.keyDown(composer(), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(picture);

    // And from inside the viewer, the ordinary case.
    await openViewer();
    fireEvent.keyDown(screen.getByRole("button", { name: "Close" }), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(onCancel).not.toHaveBeenCalled();

    // Closed, the composer's Esc stops a reply again.
    fireEvent.keyDown(composer(), { key: "Escape" });
    await waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
  });

  it("a run that starts while the viewer is open leaves focus in the viewer", async () => {
    const onCancel = vi.fn();
    const view = render(<Chat running={false} onCancel={onCancel} />);
    const { dialog } = await openViewer();
    view.rerender(<Chat running onCancel={onCancel} />);
    // The run-start focus runs in an effect; give it every chance to land.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(composer());
  });

  it("the composer reads the signal itself: while a modal holds it, no run-start focus and no Esc-to-stop", async () => {
    const onCancel = vi.fn();
    const view = render(<Chat running={false} onCancel={onCancel} />);
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" }) as HTMLElement;
    act(() => elsewhere.focus());
    // A modal with no trap of its own: only the composer's side of the rule is in play.
    let release = () => {};
    act(() => {
      release = holdModal();
    });
    view.rerender(<Chat running onCancel={onCancel} />);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(document.activeElement).toBe(elsewhere);
    fireEvent.keyDown(composer(), { key: "Escape" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(onCancel).not.toHaveBeenCalled();
    act(() => release());
    fireEvent.keyDown(composer(), { key: "Escape" });
    await waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
  });

  it("brings back focus that anything else takes while it is open, and gives it back to the picture on close", async () => {
    render(<Chat running={false} onCancel={vi.fn()} />);
    const { dialog, picture } = await openViewer();
    act(() => screen.getByRole("button", { name: "Next picture" }).focus());
    act(() => composer().focus());
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Next picture" }));
    act(() => (screen.getByRole("button", { name: "Elsewhere" }) as HTMLElement).focus());
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(picture);
  });
});
