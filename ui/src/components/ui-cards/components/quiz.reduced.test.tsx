/**
 * The quiz skill's cards under reduced motion (DECISIONS 88): a question's note is there at once on the tap, and a
 * deck's card turns at once, its face swapped in the frame of the press with nothing animated. A file of its own because
 * Motion reads the reduced-motion preference once per module.
 */
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import CardStack from "./CardStack";
import ChoiceCards from "./ChoiceCards";
import { host } from "./test-host-b";

const plain = window.matchMedia;
beforeAll(() => {
  window.matchMedia = (query: string) => ({ ...plain(query), matches: query.includes("prefers-reduced-motion") });
});
afterAll(() => {
  window.matchMedia = plain;
});

describe("under reduced motion", () => {
  it("shows a question's note whole in the frame the answer is sent", () => {
    const options = [
      { value: "kotor", title: "Kotor" },
      { value: "valletta", title: "Valletta" },
    ];
    const props = { ...host("q"), options, columns: 1, autoSubmit: true, action: { event: { name: "answer" } }, reveal: { answer: "valletta", note: "The harbour." } };
    const { container, rerender } = render(<ChoiceCards {...props} value="kotor" />);
    expect(container.querySelector(".uc-reveal")).toBeNull();
    rerender(<ChoiceCards {...props} value="kotor" sending="answer" />);
    const note = container.querySelector(".uc-reveal") as HTMLElement;
    expect(note.style.height).toBe("auto");
    expect(note).not.toHaveAttribute("data-collapsed");
  });

  it("turns a deck's opened card at once", async () => {
    const fronts = ["a"].map((id) => (
      <div key={id} id={id}>
        Front {id}
      </div>
    ));
    const backs = ["a"].map((id) => (
      <div key={`${id}-back`} id={`${id}-back`}>
        Back {id}
      </div>
    ));
    render(
      <CardStack {...host("deck")} label="Words" back={backs}>
        {fronts}
      </CardStack>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open Words, 1 card" }));
    await screen.findByRole("dialog");
    const card = document.querySelector<HTMLElement>(".uc-fan-card[data-turn]") as HTMLElement;
    fireEvent.click(card);
    // No frames: the back is there in the press's own render.
    expect(within(card).getByText("Back a")).toBeInTheDocument();
    expect(within(card).queryByText("Front a")).toBeNull();
  });
});
