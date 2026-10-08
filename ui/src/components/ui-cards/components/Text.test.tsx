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
