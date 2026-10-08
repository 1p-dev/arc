import { render, screen } from "@testing-library/react";
import UiSurface from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";
import Route from "./Route";
import { host } from "./test-host";

const dotsOf = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>(".uc-route-dot")];
const notesOf = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>(".uc-route-note")].map((note) => note.textContent);

describe("Route", () => {
  it("draws the ends at the sides, each label over what sits under it, the duration over the line and the stops under it", () => {
    const { container } = render(
      <Route {...host()} from={{ label: "07:15", sublabel: "LHR" }} to={{ label: "10:05", sublabel: "MUC" }} duration="1h 50m" stops="Direct" />,
    );
    const route = container.querySelector('[data-view="Route"]') as HTMLElement;
    const [from, line, to] = [...route.children] as HTMLElement[];
    expect(from).toHaveAttribute("data-end", "from");
    expect(to).toHaveAttribute("data-end", "to");
    expect(line).toHaveClass("uc-route-line");
    expect([...from.children].map((part) => [part.className, part.textContent])).toEqual([
      ["uc-route-label uc-tnum", "07:15"],
      ["uc-route-sub", "LHR"],
    ]);
    expect(to.textContent).toBe("10:05MUC");
    expect(notesOf(container)).toEqual(["1h 50m", "Direct"]);
    // Read in order: a screen reader hears the journey from start to end.
    expect(route.textContent).toBe("07:15LHR1h 50mDirect10:05MUC");
  });

  it("draws a dot on the line for each stop it counts, evenly spaced, never more than three, and writes no words of its own", () => {
    const count = (stops: string | number | undefined) => {
      const { container, unmount } = render(<Route {...host()} from="A" to="B" stops={stops} />);
      const read = { left: dotsOf(container).map((dot) => dot.style.left), notes: notesOf(container) };
      unmount();
      return read;
    };
    expect(count(0)).toEqual({ left: [], notes: ["", ""] });
    expect(count(1)).toEqual({ left: ["50%"], notes: ["", ""] });
    expect(count("2")).toEqual({ left: [`${100 / 3}%`, `${200 / 3}%`], notes: ["", ""] });
    expect(count(9).left).toHaveLength(3);
    // A label that starts with its count draws both, as the demo's one-stop flight does.
    expect(count("1 stop")).toEqual({ left: ["50%"], notes: ["", "1 stop"] });
    expect(count("Direct")).toEqual({ left: [], notes: ["", "Direct"] });
    expect(count(undefined)).toEqual({ left: [], notes: ["", ""] });
  });

  it("reserves the duration's and the stops' rows when the route says neither, so listed routes stay level", () => {
    const { container } = render(<Route {...host()} from="Depot" to="Your door" />);
    expect(container.querySelectorAll(".uc-route-note")).toHaveLength(2);
    expect(container.querySelector(".uc-route-sub")).toBeNull();
  });

  it("puts the vehicle's icon on the line, hidden from screen readers, and draws no icon the catalogue does not allow", () => {
    const { container, rerender } = render(<Route {...host()} from="LHR" to="MUC" icon="plane" />);
    const icon = container.querySelector(".uc-route-icon") as HTMLElement;
    expect(icon).toHaveAttribute("data-icon", "plane");
    expect(icon.querySelector("svg")).not.toBeNull();
    expect(icon.closest('[aria-hidden="true"]')).toHaveClass("uc-route-track");
    for (const name of ["train", "credit-card", "lock"]) {
      rerender(<Route {...host()} from="LHR" to="MUC" icon={name} />);
      expect(container.querySelector(".uc-route-icon")).toBeNull();
    }
  });

  it("reads a bare or bound end of any shape without throwing, and draws what it can", () => {
    const { container } = render(<Route {...host()} from={1015 as never} to={{ label: ["x"], sublabel: 7 } as never} duration={110 as never} stops={{} as never} />);
    expect(container.querySelector('[data-end="from"]')?.textContent).toBe("1015");
    expect(container.querySelector('[data-end="to"]')?.textContent).toBe("7");
    expect(notesOf(container)).toEqual(["110", ""]);
    expect(dotsOf(container)).toHaveLength(0);
  });

  it("takes the card's accessible name when it gives one, as one image", () => {
    render(<Route {...host()} from="LHR" to="MUC" stops={1} accessibility={{ label: "London to Munich, one stop", description: "Fri 17 Oct" }} />);
    const route = screen.getByRole("img", { name: "London to Munich, one stop" });
    expect(route).toHaveAttribute("title", "Fri 17 Oct");
  });

  it("takes a flex weight inside a row", () => {
    const { container } = render(<Route {...host()} from="A" to="B" weight={2} />);
    expect((container.querySelector(".uc-route") as HTMLElement).style.flex).toBe("2 1 0%");
  });
});

describe("Route through the real surface", () => {
  // As the canon stores the card: a count of stops as its digits, each end an object or a binding.
  const spec: CardSpec = {
    version: A2UI_VERSION,
    root: "root",
    components: [
      { id: "root", component: "List", children: { componentId: "leg", path: "/legs" } },
      { id: "leg", component: "Route", from: { path: "from" }, to: { path: "to" }, duration: { path: "duration" }, stops: { path: "stops" }, icon: "plane" },
    ],
  } as CardSpec;
  const record: CardRecord = {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: "ui_route0000000000000001",
    sessionKey: "agent:main:aa:test",
    projectId: null,
    title: "Flights",
    spec,
    data: {
      legs: [
        { from: { label: "07:15", sublabel: "LHR" }, to: { label: "10:05", sublabel: "MUC" }, duration: "1h 50m", stops: "Direct" },
        { from: { label: "09:40", sublabel: "LGW" }, to: { label: "14:55", sublabel: "MUC" }, duration: "4h 15m", stops: 1 },
      ],
    },
    finalActions: [],
    wait: false,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: "2026-10-09T00:00:00.000Z",
    updatedAt: "2026-10-09T00:00:00.000Z",
    answeredEntryId: null,
  };

  it("binds each item's ends, duration and stops, and a literal route stored with its count as digits draws its dots", async () => {
    const { container } = render(<UiSurface card={record} onAction={() => {}} live />);
    await screen.findByText("09:40");
    const routes = [...container.querySelectorAll<HTMLElement>('[data-view="Route"]')];
    expect(routes.map((route) => route.textContent)).toEqual(["07:15LHR1h 50mDirect10:05MUC", "09:40LGW4h 15m14:55MUC"]);
    expect(routes.map((route) => route.querySelectorAll(".uc-route-dot").length)).toEqual([0, 1]);

    const literal: CardRecord = {
      ...record,
      uiId: "ui_route0000000000000002",
      spec: { ...spec, components: [{ id: "root", component: "Route", from: { label: "18:20", sublabel: "LHR" }, to: { label: "21:10" }, duration: "1h 50m", stops: "2" }] } as CardSpec,
      data: {},
    };
    const second = render(<UiSurface card={literal} onAction={() => {}} live />);
    await screen.findByText("18:20");
    expect(second.container.querySelector('[data-view="Route"]')?.textContent).toBe("18:20LHR1h 50m21:10");
    expect(second.container.querySelectorAll(".uc-route-dot")).toHaveLength(2);
    expect(second.container.querySelector('[data-ui-cards="diagnostics"]')).toBeNull();
  });
});
