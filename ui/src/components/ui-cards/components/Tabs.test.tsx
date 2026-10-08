import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import Tabs from "./Tabs";
import { host } from "./test-host";

const TABS = [{ title: "This week" }, { title: "Next week" }, { title: "Week after" }];

describe("Tabs", () => {
  it("is a tablist whose panels arrive with the card, in order", () => {
    render(
      <Tabs {...host()} tabs={TABS} accessibility={{ label: "Week" }}>
        <p>Plan one</p>
        <p>Plan two</p>
        <p>Plan three</p>
      </Tabs>,
    );
    expect(screen.getByRole("tablist", { name: "Week" })).toBeInTheDocument();
    const tabs = screen.getAllByRole("tab");
    expect(tabs).toHaveLength(3);
    expect(tabs[0]).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tabpanel")).toHaveTextContent("Plan one");
    // Every panel stays mounted, so what was typed in one survives a switch and
    // a field in it stays registered with its form; the others are hidden.
    expect(screen.getByText("Plan two")).not.toBeVisible();
    expect(screen.getByText("Plan three")).not.toBeVisible();
  });

  it("moves the selection with the arrow keys and on click", async () => {
    render(
      <Tabs {...host()} tabs={TABS}>
        <p>Plan one</p>
        <p>Plan two</p>
        <p>Plan three</p>
      </Tabs>,
    );
    const tabs = screen.getAllByRole("tab");
    tabs[0].focus();
    fireEvent.keyDown(tabs[0], { key: "ArrowRight" });
    // Radix moves roving focus on the next tick, and automatic activation follows the focus.
    await waitFor(() => expect(tabs[1]).toHaveFocus());
    expect(tabs[1]).toHaveAttribute("aria-selected", "true");
    await waitFor(() => expect(screen.getByRole("tabpanel")).toHaveTextContent("Plan two"));
    fireEvent.mouseDown(tabs[2], { button: 0 });
    expect(tabs[2]).toHaveAttribute("aria-selected", "true");
  });

  it("takes a tab's own rendered child when the host puts it there", () => {
    render(<Tabs {...host()} tabs={[{ title: "A", child: <em>inline A</em> }, { title: "B", child: <em>inline B</em> }]} />);
    expect(screen.getByRole("tabpanel")).toHaveTextContent("inline A");
  });
});
