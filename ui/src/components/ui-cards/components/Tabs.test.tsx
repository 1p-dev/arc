import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import Tabs from "./Tabs";
import TextField from "./TextField";
import { FormFlowContext, type FormFlowApi } from "./form-context-b";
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

  it("keeps a step number with its name: the title is one label, whole, and the tab is named by all of it", () => {
    render(
      <Tabs {...host()} tabs={[{ title: "1. Your name" }, { title: "2. Favourite city" }]}>
        <p>Name</p>
        <p>City</p>
      </Tabs>,
    );
    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((tab) => tab.querySelectorAll(".uc-track-label").length)).toEqual([1, 1]);
    expect(screen.getByRole("tab", { name: "1. Your name" })).toBe(tabs[0]);
    expect(screen.getByRole("tab", { name: "2. Favourite city" })).toBe(tabs[1]);
  });

  it("keeps a read-only card's tabs for reading: they still switch and stay one tab stop", async () => {
    render(
      <Tabs {...host({ readOnly: true })} tabs={TABS}>
        <p>Plan one</p>
        <p>Plan two</p>
        <p>Plan three</p>
      </Tabs>,
    );
    const tabs = screen.getAllByRole("tab");
    for (const tab of tabs) {
      expect(tab).not.toBeDisabled();
      expect(tab).not.toHaveAttribute("aria-disabled", "true");
    }
    expect(tabs[0].tabIndex).toBe(0);
    fireEvent.mouseDown(tabs[1], { button: 0 });
    expect(tabs[1]).toHaveAttribute("aria-selected", "true");
    await waitFor(() => expect(screen.getByRole("tabpanel")).toHaveTextContent("Plan two"));
    tabs[1].focus();
    fireEvent.keyDown(tabs[1], { key: "ArrowRight" });
    await waitFor(() => expect(tabs[2]).toHaveAttribute("aria-selected", "true"));
  });

  it("in an answered form, switches tabs to read each answer while every field stays locked", async () => {
    const form: FormFlowApi = { locked: true, register: () => () => {}, changed: vi.fn() };
    const { container } = render(
      <FormFlowContext.Provider value={form}>
        <Tabs {...host()} tabs={[{ title: "1. Your name" }, { title: "2. Favourite city" }]}>
          <TextField {...host({ id: "name" })} label="Your name" required value="Frank" />
          <TextField {...host({ id: "city" })} label="Favourite city" required value="Lisbon" />
        </Tabs>
      </FormFlowContext.Provider>,
    );
    const fields = container.querySelectorAll("input");
    expect([...fields].map((field) => field.disabled)).toEqual([true, true]);
    expect([...fields].map((field) => field.value)).toEqual(["Frank", "Lisbon"]);
    fireEvent.mouseDown(screen.getByRole("tab", { name: "2. Favourite city" }), { button: 0 });
    await waitFor(() => expect(screen.getByRole("tabpanel")).toHaveTextContent("Favourite city"));
    await waitFor(() => expect(screen.getByLabelText(/Favourite city/, { selector: "input" })).toBeVisible());
    expect(screen.getByLabelText(/Favourite city/, { selector: "input" })).toBeDisabled();
    expect(form.changed).not.toHaveBeenCalled();
    // Its panels hold nothing that takes focus any more, so each is a tab stop to read from.
    expect(screen.getByRole("tabpanel").tabIndex).toBe(0);
  });

  it("makes a panel a tab stop only while nothing in it takes focus: Tab goes from a live form's tab to its field", () => {
    const { container } = render(
      <Tabs {...host()} tabs={[{ title: "1. Your name" }, { title: "Notes" }]}>
        <TextField {...host({ id: "name" })} label="Your name" value="" />
        <p>Nothing to fill in here.</p>
      </Tabs>,
    );
    const panels = container.querySelectorAll('[role="tabpanel"]');
    expect([...panels].map((panel) => (panel as HTMLElement).tabIndex)).toEqual([-1, 0]);
  });
});
