import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

const phone = vi.hoisted(() => ({ on: false }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => phone.on }));

import { ResponsivePopover } from "@/components/ui/responsive-popover";
import { BACK_LAYER_STATE_KEY } from "@/lib/back-closes";

/**
 * One picker, written once: a popover on a desktop, the one sheet on a phone (private-repo/1p/plans/mobile-shell/,
 * section 04, "one sheet"; lane 3).
 */

const onLayerEntry = () => (window.history.state as Record<string, unknown> | null)?.[BACK_LAYER_STATE_KEY] === true;

afterEach(async () => {
  cleanup();
  phone.on = false;
  await waitFor(() => expect(onLayerEntry()).toBe(false));
});

function Picker({ onPick = () => {} }: { onPick?: (value: string) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <ResponsivePopover
      open={open}
      onOpenChange={setOpen}
      trigger={<button type="button">Choose</button>}
      title="Choose a thing"
      popover={{ align: "start", className: "w-72 p-0" }}
    >
      {(surface) => (
        <div data-testid="body" data-surface={surface}>
          <button
            type="button"
            onClick={() => {
              onPick("one");
              setOpen(false);
            }}
          >
            One
          </button>
        </div>
      )}
    </ResponsivePopover>
  );
}

describe("a responsive picker", () => {
  it("is a popover under its trigger on a desktop, with the desktop's own classes", () => {
    render(<Picker />);
    fireEvent.click(screen.getByRole("button", { name: "Choose" }));
    expect(screen.getByTestId("body")).toHaveAttribute("data-surface", "popover");
    const popover = screen.getByTestId("body").closest("[role='dialog']")!;
    expect(popover).toHaveClass("w-72");
    expect(document.querySelector("[data-responsive-sheet]")).toBeNull();
  });

  it("is the sheet from the bottom on a phone, titled, clearing the home indicator", () => {
    phone.on = true;
    render(<Picker />);
    fireEvent.click(screen.getByRole("button", { name: "Choose" }));
    const sheet = screen.getByRole("dialog", { name: "Choose a thing" });
    expect(sheet).toHaveAttribute("data-responsive-sheet");
    expect(screen.getByTestId("body")).toHaveAttribute("data-surface", "sheet");
    expect(sheet.querySelector("[data-sheet-foot]")).not.toBeNull();
  });

  it("closes on Escape on a phone and gives focus back to its trigger", async () => {
    phone.on = true;
    render(<Picker />);
    const trigger = screen.getByRole("button", { name: "Choose" });
    trigger.focus();
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("closes on the phone's Back", async () => {
    phone.on = true;
    render(<Picker />);
    fireEvent.click(screen.getByRole("button", { name: "Choose" }));
    expect(onLayerEntry()).toBe(true);
    act(() => window.history.back());
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("closes on a choice, on both surfaces", async () => {
    for (const on of [false, true]) {
      phone.on = on;
      const onPick = vi.fn();
      const { unmount } = render(<Picker onPick={onPick} />);
      fireEvent.click(screen.getByRole("button", { name: "Choose" }));
      fireEvent.click(screen.getByRole("button", { name: "One" }));
      expect(onPick).toHaveBeenCalledWith("one");
      await waitFor(() => expect(screen.queryByTestId("body")).not.toBeInTheDocument());
      unmount();
      await waitFor(() => expect(onLayerEntry()).toBe(false));
    }
  });

  it("keeps a replace navigation made by a phone sheet choice when the sheet closes", async () => {
    phone.on = true;
    const startPath = window.location.pathname;
    window.history.replaceState({ idx: 0 }, "", "/jobs/demo/team");
    try {
      render(
        <Picker
          onPick={() => {
            window.history.replaceState({ idx: 0 }, "", "/jobs/demo/plan");
          }}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Choose" }));
      fireEvent.click(screen.getByRole("button", { name: "One" }));
      await waitFor(() => expect(screen.queryByTestId("body")).not.toBeInTheDocument());
      // Let back-closes' deferred cleanup run; it must not step back to /team.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(window.location.pathname).toBe("/jobs/demo/plan");
    } finally {
      window.history.replaceState({ idx: 0 }, "", startPath);
    }
  });

  it("closes on a press outside on a desktop", async () => {
    render(<Picker />);
    fireEvent.click(screen.getByRole("button", { name: "Choose" }));
    await screen.findByTestId("body");
    // Radix listens for the outside press from the next task on.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    fireEvent.pointerDown(document.body);
    await waitFor(() => expect(screen.queryByTestId("body")).not.toBeInTheDocument());
  });

  it("lets a phone sheet keep focus on another control it opened when closing", async () => {
    phone.on = true;
    function Handoff() {
      const [open, setOpen] = useState(false);
      const [handed, setHanded] = useState(false);
      return (
        <>
          <ResponsivePopover
            open={open}
            onOpenChange={setOpen}
            trigger={<button type="button">Open menu</button>}
            title="Menu"
            onCloseAutoFocus={(event) => {
              if (handed) event.preventDefault();
            }}
          >
            <button
              type="button"
              onClick={() => {
                setHanded(true);
                setOpen(false);
              }}
            >
              Open list
            </button>
          </ResponsivePopover>
          {handed ? <button type="button" ref={(el) => el?.focus()}>Agent choice</button> : null}
        </>
      );
    }
    render(<Handoff />);
    const trigger = screen.getByRole("button", { name: "Open menu" });
    trigger.focus();
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "Open list" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Agent choice" })).toHaveFocus();
  });
});
