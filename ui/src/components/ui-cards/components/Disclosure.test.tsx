import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import Column from "./Column";
import Disclosure from "./Disclosure";
import FactList from "./FactList";
import Link from "./Link";
import Row from "./Row";
import Text from "./Text";
import { host } from "./test-host";
import { drawn } from "./test-styles";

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

  it("draws nothing when no view in its body draws: no facts, a link with no address, a text with no words (DECISIONS 79)", () => {
    // The operator's screenshot: a "Fare rules" chevron and label on a fare that came with no rules, opening onto nothing.
    const { container } = render(
      <div className="ui-card">
        <Disclosure
          {...host()}
          summary="Fare rules"
          child={
            <Column {...host()}>
              <FactList {...host()} facts={[]} />
              <Row {...host()}>
                <Link {...host()} href={undefined as unknown as string} label="View fare" />
                <Text {...host()} text="" />
              </Row>
            </Column>
          }
        />
      </div>,
    );
    // What draws nothing is a rule of the stylesheet (DECISIONS 79): it reaches the disclosure, toggle and all.
    expect(drawn(container.querySelector('[data-view="Disclosure"]'))).toBe(false);
    expect(drawn(screen.getByRole("button", { name: "Fare rules" }))).toBe(false);
  });

  it("draws as before when its body has something: words, facts, a picture, an icon or a control", () => {
    for (const [name, body] of [
      ["words", <Column key="words" {...host()}><Text {...host()} text="Seats are given at check-in" /></Column>],
      ["facts", <FactList key="facts" {...host()} facts={[{ label: "Bags", value: "Cabin only" }]} />],
      ["a picture", <img key="img" src="https://images.example.com/a.png" alt="" />],
      ["an icon", <svg key="svg" aria-hidden="true" />],
      ["a control", <input key="input" aria-label="Seat" />],
    ] as const) {
      const { container, unmount } = render(
        <div className="ui-card">
          <Disclosure {...host()} summary="Details" child={body} />
        </div>,
      );
      expect(drawn(screen.getByRole("button", { name: "Details" })), name).toBe(true);
      expect(drawn(container.querySelector('[data-view="Disclosure"]')), name).toBe(true);
      unmount();
    }
  });

  it("comes back when its body gains something after it was drawn, with no new render of its own", () => {
    render(
      <div className="ui-card">
        <Disclosure {...host()} summary="Details" child={<Grows />} />
      </div>,
    );
    expect(drawn(screen.getByRole("button", { name: "Details" }))).toBe(false);
    act(() => grow());
    expect(drawn(screen.getByRole("button", { name: "Details" }))).toBe(true);
  });

  it("goes when its body loses what it had", () => {
    const at = (facts: Array<{ label: string; value: string }>) => (
      <div className="ui-card">
        <Disclosure {...host()} summary="Details" child={<FactList {...host()} facts={facts} />} />
      </div>
    );
    const { rerender } = render(at([{ label: "Note", value: "Seats at check-in" }]));
    expect(drawn(screen.getByRole("button", { name: "Details" }))).toBe(true);
    rerender(at([]));
    expect(drawn(screen.getByRole("button", { name: "Details" }))).toBe(false);
  });
});
