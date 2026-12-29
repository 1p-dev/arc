/** @vitest-environment jsdom */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InternalEventCard } from "@/components/assistant-ui/thread/cards";
import { AnimatedCollapse } from "@/components/assistant-ui/thread/disclosure";
import { ProgressLog, ProgressLogToggle } from "@/components/assistant-ui/thread/ProgressLog";
import * as cardMotion from "@/components/ui-cards/components/motion";

afterEach(() => {
  vi.restoreAllMocks();
});

const collapseBoxOf = (container: HTMLElement) => container.querySelector(".flow-root")?.parentElement as HTMLElement;

describe("AnimatedCollapse keyboard and screen-reader visibility", () => {
  it("keeps a closed body out of the tab order and accessibility tree", () => {
    const { container } = render(
      <MemoryRouter>
        <InternalEventCard
          data={{
            events: [
              {
                task: "Summarise notes",
                status: "completed",
                agentId: "main",
                result: "Done. See [summary report](https://example.com/report).",
              },
            ],
            remainder: "",
          }}
        />
      </MemoryRouter>,
    );

    const toggle = screen.getByRole("button", { name: /Task completion/i });
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    const box = collapseBoxOf(container);
    expect(box.style.height).toBe("0px");
    expect(box).toHaveAttribute("inert");
    expect(box).toHaveAttribute("aria-hidden", "true");
    expect(box).toHaveClass("invisible");

    // Nothing inside the closed body is exposed to assistive technology.
    expect(screen.queryByRole("link", { name: "summary report" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Open main/i })).toBeNull();
  });

  it("makes content usable at once when opening and hides it again as soon as closing starts", async () => {
    function Card() {
      const [open, setOpen] = useState(false);
      return (
        <div>
          <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
            Toggle card
          </button>
          <AnimatedCollapse open={open}>
            <button type="button">Inner action</button>
            <a href="https://example.com/details">Details link</a>
          </AnimatedCollapse>
        </div>
      );
    }

    const { container } = render(<Card />);
    const toggle = screen.getByRole("button", { name: "Toggle card" });
    const box = collapseBoxOf(container);

    expect(box).toHaveAttribute("inert");
    expect(box).toHaveAttribute("aria-hidden", "true");
    expect(box).toHaveClass("invisible");

    // Opening exposes the content immediately before any animation finishes.
    fireEvent.click(toggle);
    expect(box).not.toHaveAttribute("inert");
    expect(box).not.toHaveAttribute("aria-hidden");
    expect(box).not.toHaveClass("invisible");
    expect(screen.getByRole("button", { name: "Inner action" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Details link" })).toBeInTheDocument();

    // Closing immediately marks the body inert and aria-hidden, then invisible once settled.
    fireEvent.click(toggle);
    expect(box).toHaveAttribute("inert");
    expect(box).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByRole("button", { name: "Inner action" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Details link" })).toBeNull();
    await waitFor(() => expect(box).toHaveClass("invisible"));
  });

  it("moves focus to the card's own button when it closes while focus is inside", () => {
    let closeCard!: () => void;

    function Card() {
      const [open, setOpen] = useState(true);
      closeCard = () => setOpen(false);
      return (
        <div>
          <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
            Task completion
          </button>
          <AnimatedCollapse open={open}>
            <button type="button">Inner button</button>
          </AnimatedCollapse>
        </div>
      );
    }

    const { container } = render(<Card />);
    const toggle = screen.getByRole("button", { name: "Task completion" });
    const innerButton = screen.getByRole("button", { name: "Inner button" });
    const focusSpy = vi.spyOn(toggle, "focus");

    innerButton.focus();
    expect(document.activeElement).toBe(innerButton);

    act(() => closeCard());

    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
    expect(document.activeElement).toBe(toggle);
    const box = collapseBoxOf(container);
    expect(box).toHaveAttribute("inert");
    expect(box).toHaveAttribute("aria-hidden", "true");
  });

  it("returns focus to the toggle when wrapped or paired via a header bar or aria-controls", () => {
    let closeWrapped!: () => void;
    let closeBar!: () => void;
    let closeControlled!: () => void;

    function Cases() {
      const [wrappedOpen, setWrappedOpen] = useState(true);
      const [barOpen, setBarOpen] = useState(true);
      const [ctrlOpen, setCtrlOpen] = useState(true);
      closeWrapped = () => setWrappedOpen(false);
      closeBar = () => setBarOpen(false);
      closeControlled = () => setCtrlOpen(false);
      return (
        <>
          <div>
            <button type="button" aria-expanded={wrappedOpen} onClick={() => setWrappedOpen((v) => !v)}>
              Wrapped toggle
            </button>
            <div>
              <AnimatedCollapse open={wrappedOpen}>
                <button type="button">Wrapped inner</button>
              </AnimatedCollapse>
            </div>
          </div>

          <div>
            <div>
              <button type="button" aria-expanded={barOpen} onClick={() => setBarOpen((v) => !v)}>
                Bar toggle
              </button>
              <a href="https://example.com/vault">Review</a>
            </div>
            <AnimatedCollapse open={barOpen}>
              <button type="button">Bar inner</button>
            </AnimatedCollapse>
          </div>

          <div>
            <div>
              <button
                type="button"
                aria-expanded={ctrlOpen}
                aria-controls="panel-region"
                onClick={() => setCtrlOpen((v) => !v)}
              >
                Controlled toggle
              </button>
              <button type="button">Other footer button</button>
            </div>
            <AnimatedCollapse open={ctrlOpen}>
              <div id="panel-region" role="region">
                <button type="button">Controlled inner</button>
              </div>
            </AnimatedCollapse>
          </div>
        </>
      );
    }

    render(<Cases />);

    screen.getByRole("button", { name: "Wrapped inner" }).focus();
    act(() => closeWrapped());
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Wrapped toggle" }));

    screen.getByRole("button", { name: "Bar inner" }).focus();
    act(() => closeBar());
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Bar toggle" }));

    screen.getByRole("button", { name: "Controlled inner" }).focus();
    act(() => closeControlled());
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Controlled toggle" }));
  });

  it("leaves focus alone when closing a card whose focus is already elsewhere", () => {
    let closeCard!: () => void;

    function Card() {
      const [open, setOpen] = useState(true);
      closeCard = () => setOpen(false);
      return (
        <>
          <button type="button">Outside button</button>
          <div>
            <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
              Card toggle
            </button>
            <AnimatedCollapse open={open}>
              <button type="button">Inner button</button>
            </AnimatedCollapse>
          </div>
        </>
      );
    }

    render(<Card />);
    const outside = screen.getByRole("button", { name: "Outside button" });
    outside.focus();

    act(() => closeCard());
    expect(document.activeElement).toBe(outside);
  });

  it("returns focus to ProgressLogToggle when ProgressLog closes from its own header button", () => {
    function Panel() {
      const [open, setOpen] = useState(true);
      return (
        <div>
          <ProgressLogToggle count={1} open={open} onToggle={() => setOpen((v) => !v)} controlsId="log-panel-1" />
          <ProgressLog
            id="log-panel-1"
            open={open}
            onClose={() => setOpen(false)}
            entries={[{ id: "step-1", kind: "note", label: "Checked files", status: "done" }]}
          />
        </div>
      );
    }

    render(<Panel />);
    const toggle = screen.getByRole("button", { name: "Hide what happened (1 step)" });
    const closeHeader = screen.getByRole("button", { name: "Hide what happened" });

    closeHeader.focus();
    fireEvent.click(closeHeader);

    expect(document.activeElement).toBe(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
  });

  it("stays out of the tab order and returns focus immediately under reduced motion", () => {
    vi.spyOn(cardMotion, "useReduce").mockReturnValue(true);
    let closeCard!: () => void;

    function Card() {
      const [open, setOpen] = useState(true);
      closeCard = () => setOpen(false);
      return (
        <div>
          <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
            Task completion
          </button>
          <AnimatedCollapse open={open}>
            <button type="button">Inner action</button>
          </AnimatedCollapse>
        </div>
      );
    }

    const { container } = render(<Card />);
    const toggle = screen.getByRole("button", { name: "Task completion" });
    const inner = screen.getByRole("button", { name: "Inner action" });
    const box = collapseBoxOf(container);

    expect(box.style.height).toBe("auto");
    inner.focus();
    act(() => closeCard());

    expect(document.activeElement).toBe(toggle);
    expect(box.style.height).toBe("0px");
    expect(box).toHaveAttribute("inert");
    expect(box).toHaveAttribute("aria-hidden", "true");
    expect(box).toHaveClass("invisible");
  });
});
