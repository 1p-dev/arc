import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import Disclosure from "./Disclosure";
import FactList from "./FactList";
import Link from "./Link";
import { drawsNothing } from "./reveal";
import { host } from "./test-host";

/** A body that gains its words on its own, with no new render of the disclosure around it (a bound value updated). */
let grow: () => void = () => {};
function Grows() {
  const [words, setWords] = useState<string | null>(null);
  grow = () => setWords("Checked bag from £28");
  return words ? <p>{words}</p> : null;
}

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

  it("draws nothing when its body draws nothing: no facts, a link with no address (DECISIONS 79)", () => {
    // The operator's screenshot: a "Fare rules" chevron and label on a fare that came with no rules, opening onto nothing.
    const { container } = render(
      <Disclosure
        {...host()}
        summary="Fare rules"
        child={
          <div>
            <FactList {...host()} facts={[]} />
            <Link {...host()} href={undefined as unknown as string} label="View fare" />
          </div>
        }
      />,
    );
    expect(screen.queryByRole("button", { name: "Fare rules" })).toBeNull();
    const root = container.querySelector('[data-view="Disclosure"]') as HTMLElement;
    expect(root).toHaveAttribute("hidden");
    expect(root).not.toBeVisible();
    expect(screen.queryByText("Fare rules")).not.toBeVisible();
  });

  it("draws as before when its body has something: words, a picture, an icon or a control", () => {
    for (const [name, body] of [
      ["words", <FactList key="facts" {...host()} facts={[{ label: "Bags", value: "Cabin only" }]} />],
      ["a picture", <img key="img" src="https://images.example.com/a.png" alt="" />],
      ["an icon", <svg key="svg" aria-hidden="true" />],
      ["a control", <input key="input" aria-label="Seat" />],
    ] as const) {
      const { container, unmount } = render(<Disclosure {...host()} summary="Details" child={body} />);
      expect(screen.getByRole("button", { name: "Details" }), name).toBeVisible();
      expect(container.querySelector('[data-view="Disclosure"]'), name).not.toHaveAttribute("hidden");
      unmount();
    }
  });

  it("comes back when its body gains something after it was drawn, with no new render of its own", async () => {
    render(<Disclosure {...host()} summary="Details" child={<Grows />} />);
    expect(screen.queryByRole("button", { name: "Details" })).toBeNull();
    act(() => grow());
    await waitFor(() => expect(screen.getByRole("button", { name: "Details" })).toBeVisible());
  });

  it("goes when its body loses what it had", async () => {
    const { rerender } = render(<Disclosure {...host()} summary="Details" child={<FactList {...host()} facts={[{ label: "Note", value: "Seats at check-in" }]} />} />);
    expect(screen.getByRole("button", { name: "Details" })).toBeVisible();
    rerender(<Disclosure {...host()} summary="Details" child={<FactList {...host()} facts={[]} />} />);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Details" })).toBeNull());
  });

  it("counts a body as empty when all it holds is itself hidden: a disclosure inside it with nothing to open", () => {
    const outer = document.createElement("div");
    outer.innerHTML = '<div hidden><button>Fare rules</button></div><dl></dl>';
    expect(drawsNothing(outer)).toBe(true);
    outer.innerHTML = '<div hidden><button>Fare rules</button></div><dl><dt>Bags</dt></dl>';
    expect(drawsNothing(outer)).toBe(false);
    outer.innerHTML = " <span> </span> ";
    expect(drawsNothing(outer)).toBe(true);
  });
});
