import { fireEvent, render, screen } from "@testing-library/react";
import Disclosure from "./Disclosure";
import { host } from "./test-host";

describe("Disclosure", () => {
  it("toggles aria-expanded and controls its body", () => {
    render(
      <Disclosure {...host()} summary="Fare rules">
        <p>No refunds</p>
      </Disclosure>,
    );
    const button = screen.getByRole("button", { name: "Fare rules" });
    expect(button).toHaveAttribute("aria-expanded", "false");
    const body = document.getElementById(button.getAttribute("aria-controls") as string) as HTMLElement;
    expect(body).not.toBeNull();
    expect(body).toHaveAttribute("data-collapsed", "true");
    expect(body.style.height).toBe("0px");
    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(body).not.toHaveAttribute("data-collapsed");
    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-expanded", "false");
  });

  it("starts open when the card says so and follows a later change of the bound value", () => {
    const { rerender } = render(
      <Disclosure {...host()} summary="More" open>
        <p>Detail</p>
      </Disclosure>,
    );
    const button = screen.getByRole("button", { name: "More" });
    expect(button).toHaveAttribute("aria-expanded", "true");
    const body = document.getElementById(button.getAttribute("aria-controls") as string) as HTMLElement;
    expect(body.style.height).toBe("auto");
    rerender(
      <Disclosure {...host()} summary="More" open={false}>
        <p>Detail</p>
      </Disclosure>,
    );
    expect(button).toHaveAttribute("aria-expanded", "false");
  });

  it("keeps its clicks from reaching a selectable parent", () => {
    const parent = vi.fn();
    render(
      <div onClick={parent} onKeyDown={parent}>
        <Disclosure {...host()} summary="More">
          <p>Detail</p>
        </Disclosure>
      </div>,
    );
    const button = screen.getByRole("button", { name: "More" });
    fireEvent.click(button);
    fireEvent.keyDown(button, { key: "Enter" });
    expect(parent).not.toHaveBeenCalled();
  });
});
