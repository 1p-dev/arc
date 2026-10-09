/**
 * Done is drawn alone, whatever Motion's frames do (the form-keys lane's "Submit over Done", ported by hand onto the
 * measured Button). On the live chat page frames came 200 to 500 ms apart around an answer, and a Motion exit and a
 * Motion target were seen to stop there for good: an answered form kept its "Submit" face over "Done", and its Back
 * button drawn beside it (planning/ui-cards/lanes/form-keys.md, runs before-1 and after-1). Here Motion gets no
 * animation frame at all, the worst case of that page: what the button shows must not depend on a Motion animation
 * finishing. The label's roll lands on a timer as well as on its last frame, and a button leaving a locked card fades
 * in CSS (`data-leaving`, styles/motion.css) and is unmounted on a timer, with no presence exit to wait on.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

// Before Motion loads: its frame loop takes `requestAnimationFrame` once, when its module is first evaluated.
vi.hoisted(() => {
  globalThis.requestAnimationFrame = () => 0;
  globalThis.cancelAnimationFrame = () => {};
});

import Button from "./Button";
import { host } from "./test-host";
import type { HostProps } from "./types";

const submit = { event: { name: "submit" } };
const back = { event: { name: "back" } };
const later = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

function Footer(over: Partial<HostProps>) {
  return (
    <div>
      <Button {...host({ id: "back", ...over })} variant="borderless" label="Back" icon="chevron-left" action={back} />
      <Button {...host({ id: "submit", ...over })} variant="primary" label="Send" iconEnd="arrow-right" action={submit} />
    </div>
  );
}

/** The faces the primary draws, as text, and where each label sits in its window. */
function faces(container: HTMLElement) {
  const pill = container.querySelector('[data-variant="primary"]') as HTMLElement;
  return [...pill.querySelectorAll<HTMLElement>(".uc-btn-face")].map((face) => {
    const inner = face.querySelector<HTMLElement>(".uc-btn-inner")!;
    return { text: inner.textContent, transform: inner.style.transform || "none" };
  });
}

describe("the measured Button with no animation frames", () => {
  it("draws Done alone once the answer lands, after a busy press", async () => {
    const { container, rerender } = render(<Footer />);
    rerender(<Footer sending="submit" />);
    rerender(<Footer answered="submit" />);
    await later(450);
    expect(faces(container)).toEqual([{ text: "Done", transform: "none" }]);
    expect(screen.getByRole("button", { name: "Done" })).toBeDisabled();
  });

  it("draws Done alone after the host's states bounced (busy, idle, busy, Done) within a few frames", async () => {
    const { container, rerender } = render(<Footer />);
    rerender(<Footer sending="submit" />);
    rerender(<Footer />);
    rerender(<Footer sending="submit" />);
    await later(40);
    rerender(<Footer answered="submit" />);
    await later(450);
    expect(faces(container)).toEqual([{ text: "Done", transform: "none" }]);
  });

  it("takes a button leaving a locked card out of reach at once, fades it in CSS and unmounts it after", async () => {
    const { container, rerender } = render(<Footer />);
    rerender(<Footer answered="submit" />);
    const leaving = container.querySelector('[data-leaving]') as HTMLButtonElement;
    expect(leaving).not.toBeNull();
    expect(leaving).toHaveTextContent("Back");
    expect(leaving).toHaveAttribute("aria-hidden", "true");
    expect(leaving).toHaveAttribute("tabindex", "-1");
    expect(leaving).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
    await later(450);
    expect(container.textContent).not.toContain("Back");
    // The answer withdrawn, it comes back, reachable.
    rerender(<Footer />);
    const again = screen.getByRole("button", { name: "Back" });
    expect(again).not.toHaveAttribute("data-leaving");
    // Sized as it is drawn again: a measured pill with no width would draw 0 px wide.
    expect(again.style.width).toMatch(/^\d+px$/);
    const css = readFileSync(join(__dirname, "../styles/motion.css"), "utf8");
    expect(css).toMatch(/\.ui-card \.uc-btn\[data-leaving\] \{[^}]*opacity: 0;[^}]*visibility: hidden;/);
  });
});
