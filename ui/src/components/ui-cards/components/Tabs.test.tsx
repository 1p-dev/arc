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

  it("draws the tab list as the segmented track Segmented draws: the pill, its row, the thumb below the labels", () => {
    const { container } = render(
      <Tabs {...host()} tabs={TABS} accessibility={{ label: "Week" }}>
        <p>Plan one</p>
        <p>Plan two</p>
        <p>Plan three</p>
      </Tabs>,
    );
    const list = screen.getByRole("tablist", { name: "Week" });
    expect(list).toHaveClass("uc-track-row");
    expect(list.parentElement).toHaveClass("uc-track");
    const thumb = list.querySelector(".uc-track-thumb");
    expect(thumb).toHaveAttribute("aria-hidden", "true");
    expect(list.firstElementChild).toBe(thumb);
    for (const tab of screen.getAllByRole("tab")) {
      // The track's item and nothing else: no selection ring, no shadcn pill utilities, no focus ring of its own.
      expect(tab.className).toBe("uc-track-item");
      expect(tab.querySelector(".uc-track-label")?.textContent).toBe(tab.textContent);
    }
    expect(container.querySelector(".uc-sel")).toBeNull();
    // The panel is flat: no surface class, nothing nested.
    expect(screen.getByRole("tabpanel").className).toBe("uc-tabpanel");
  });

  it("is one tab stop: the chosen tab, never the list, and the stop follows the choice", async () => {
    render(
      <Tabs {...host()} tabs={TABS}>
        <p>Plan one</p>
        <p>Plan two</p>
        <p>Plan three</p>
      </Tabs>,
    );
    const list = screen.getByRole("tablist");
    const tabs = screen.getAllByRole("tab");
    expect(list.tabIndex).toBe(-1);
    expect(tabs.map((tab) => tab.tabIndex)).toEqual([0, -1, -1]);
    tabs[0].focus();
    fireEvent.keyDown(tabs[0], { key: "End" });
    await waitFor(() => expect(tabs[2]).toHaveFocus());
    expect(tabs[2]).toHaveAttribute("aria-selected", "true");
    expect(tabs.map((tab) => tab.tabIndex)).toEqual([-1, -1, 0]);
  });
});
