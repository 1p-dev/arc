import { render, screen } from "@testing-library/react";
import Text from "./Text";
import { host } from "./test-host";

describe("Text", () => {
  it("renders Markdown with HTML off", () => {
    const { container } = render(<Text {...host()} text={"Hello **there** and <b>raw</b> text"} />);
    expect(screen.getByText("there").tagName).toBe("STRONG");
    expect(container.querySelector("b")).toBeNull();
  });

  it("gives a heading variant the matching heading level and keeps the Markdown inline", () => {
    render(<Text {...host()} text="Pick a *plan*" variant="h2" />);
    const heading = screen.getByRole("heading", { level: 2, name: "Pick a plan" });
    expect(heading).toHaveAttribute("data-variant", "h2");
    expect(heading.querySelector("p")).toBeNull();
    expect(heading.querySelector("em")).not.toBeNull();
  });

  it("caps a heading written inside the text at the h2 size", () => {
    render(<Text {...host()} text={"# Shouting\n\nbody"} />);
    const heading = screen.getByRole("heading", { name: "Shouting" });
    expect(heading.tagName).toBe("H2");
    expect(heading).toHaveAttribute("data-variant", "h2");
  });

  it("keeps a heading's own number: a heading, a caption or an overline is one line of words, never a list (live check 2026-10-12, fault 10)", () => {
    // The quiz's all-at-once card: five headings "1. Which canals does the wheel link?" drew without their numbers,
    // because "1. " began an ordered list whose marker is not text.
    render(<Text {...host()} text="1. Which canals does the wheel link?" variant="h4" />);
    expect(screen.getByRole("heading", { level: 4 })).toHaveTextContent(/^1\. Which canals does the wheel link\?$/);
    const cases: Array<[string, "h2" | "caption" | "overline"]> = [
      ["2) Second question", "h2"],
      ["- A dash first", "caption"],
      ["+ A plus first", "overline"],
      ["# Not a heading", "caption"],
      ["> Not a quote", "h2"],
      ["---", "caption"],
    ];
    for (const [source, variant] of cases) {
      const { container, unmount } = render(<Text {...host()} text={source} variant={variant} />);
      const el = container.querySelector(".uc-text") as HTMLElement;
      expect(el.textContent, source).toBe(source);
      expect(el.querySelector("ol, ul, li, h1, h2, h3, h4, h5, h6, blockquote, hr"), source).toBeNull();
      unmount();
    }
    // Inline Markdown still reads inside a heading.
    const { container } = render(<Text {...host()} text="3. The **Forth** and Clyde" variant="h3" />);
    expect(container.querySelector("h3")).toHaveTextContent(/^3\. The Forth and Clyde$/);
    expect(container.querySelector("h3 strong")).toHaveTextContent("Forth");
  });

  it("still draws a list in a body Text", () => {
    const { container } = render(<Text {...host()} text={"1. Crush the berries\n2. Cure the fish"} />);
    expect(container.querySelectorAll("ol > li")).toHaveLength(2);
  });

  it("marks a figure, a word or two or a short amount, and never a sentence (live check 2026-10-12, fault 4)", () => {
    // A row card keeps a figure at its end on one line (components.css); a sentence after a number must wrap.
    const figures = ["€1.20", "£36,200", "280 mi", "4 yrs", "12%", "Free", "Sold out", "From €120 a night", "4."];
    const words = [
      "Cover, weigh it down and chill for 48 hours, turning it every 12 hours.",
      "Crush the juniper berries and stir them into the cure.",
      "Ricotta or peas, baked",
      "£1\n£2",
    ];
    for (const [source, figure] of [...figures.map((f) => [f, true] as const), ...words.map((w) => [w, false] as const)]) {
      const { container, unmount } = render(<Text {...host()} text={source} />);
      expect((container.querySelector(".uc-text") as HTMLElement).hasAttribute("data-figure"), source).toBe(figure);
      unmount();
    }
  });

  it("caps lines through maxLines", () => {
    render(<Text {...host()} text="A long paragraph" maxLines={2} />);
    const el = screen.getByText("A long paragraph").closest(".uc-text") as HTMLElement;
    expect(el).toHaveAttribute("data-clamp", "true");
    expect(el.style.getPropertyValue("--uc-lines")).toBe("2");
  });

  it("marks the overline and the tone on the element", () => {
    render(<Text {...host()} text="For teams" variant="overline" tone="success" />);
    const el = screen.getByText("For teams");
    expect(el).toHaveAttribute("data-variant", "overline");
    expect(el).toHaveAttribute("data-tone", "success");
  });

  it("drops a link to a protocol outside the allow-list and keeps an https one", () => {
    render(<Text {...host()} text="[bad](javascript:alert(1)) and [good](https://example.com/x) and [mail](mailto:a@b.c)" />);
    expect(screen.queryByRole("link", { name: "bad" })).toBeNull();
    expect(screen.getByText("bad").tagName).toBe("SPAN");
    const good = screen.getByRole("link", { name: "good" });
    expect(good).toHaveAttribute("href", "https://example.com/x");
    expect(good).toHaveAttribute("rel", "noopener noreferrer");
    expect(good).toHaveAttribute("target", "_blank");
    expect(screen.getByRole("link", { name: "mail" })).toHaveAttribute("href", "mailto:a@b.c");
  });

  it("drops an image written in the text", () => {
    const { container } = render(<Text {...host()} text="![alt](https://example.com/a.png) after" />);
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText("after")).toBeInTheDocument();
  });

  it("draws nothing for a missing text rather than throwing, and a number as its digits", () => {
    // A row bound to a part only some items carry draws nothing for the others (list-rows.test.tsx).
    const { container } = render(<Text {...host()} text={undefined as unknown as string} />);
    expect(container.querySelector(".uc-text")).toBeNull();
    render(<Text {...host()} text={42 as unknown as string} />);
    expect(screen.getByText("42").closest(".uc-text")).not.toBeNull();
  });
});
