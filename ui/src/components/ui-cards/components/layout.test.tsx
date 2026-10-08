import { render, screen } from "@testing-library/react";
import Card from "./Card";
import Column from "./Column";
import Divider from "./Divider";
import FactList from "./FactList";
import Grid from "./Grid";
import List from "./List";
import Row from "./Row";
import { host } from "./test-host";

describe("Row and Column", () => {
  it("map the standard justify and align names to flexbox", () => {
    render(
      <Row {...host()} justify="spaceBetween" align="center" accessibility={{ label: "Actions" }}>
        <span>a</span>
        <span>b</span>
      </Row>,
    );
    const row = screen.getByRole("group", { name: "Actions" });
    expect(row).toHaveClass("uc-row");
    expect(row.style.justifyContent).toBe("space-between");
    expect(row.style.alignItems).toBe("center");
    expect(row).toHaveAttribute("data-justify", "spaceBetween");
  });

  it("ignore a value outside the enum and apply a weight as flex", () => {
    const { container } = render(
      <Column {...host()} justify={"marquee" as never} weight={2}>
        <span>a</span>
      </Column>,
    );
    const column = container.firstElementChild as HTMLElement;
    expect(column.style.justifyContent).toBe("");
    expect(column.style.flex).toBe("2 1 0%");
  });
});

describe("List", () => {
  it("is a list with one item per child, vertical by default", () => {
    render(
      <List {...host()}>
        <span>one</span>
        <span>two</span>
      </List>,
    );
    const list = screen.getByRole("list");
    expect(list).toHaveAttribute("data-direction", "vertical");
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });

  it("goes horizontal when asked", () => {
    render(
      <List {...host()} direction="horizontal">
        <span>one</span>
      </List>,
    );
    expect(screen.getByRole("list")).toHaveAttribute("data-direction", "horizontal");
  });
});

describe("Card", () => {
  it("is a surface, and a Card inside it takes the inner tier", () => {
    render(
      <Card {...host({ id: "outer" })} accessibility={{ label: "Outer" }}>
        <Card {...host({ id: "inner" })} accessibility={{ label: "Inner" }}>
          <span>x</span>
        </Card>
      </Card>,
    );
    expect(screen.getByRole("region", { name: "Outer" })).toHaveAttribute("data-tier", "surface");
    expect(screen.getByRole("region", { name: "Inner" })).toHaveAttribute("data-tier", "inner");
  });

  it("draws the child the host renders under its own prop name", () => {
    render(<Card {...host()} accessibility={{ label: "C" }} child={<em>rendered child</em>} />);
    expect(screen.getByRole("region", { name: "C" })).toHaveTextContent("rendered child");
  });

  it("carries the density", () => {
    render(
      <Card {...host({ density: "compact" })} accessibility={{ label: "C" }}>
        <span>x</span>
      </Card>,
    );
    expect(screen.getByRole("region", { name: "C" })).toHaveAttribute("data-density", "compact");
  });
});

describe("Divider", () => {
  it("is a decorative hairline, horizontal unless told otherwise", () => {
    const { container, rerender } = render(<Divider {...host()} />);
    expect(container.querySelector(".uc-divider")).toHaveAttribute("data-orientation", "horizontal");
    rerender(<Divider {...host()} axis="vertical" />);
    expect(container.querySelector(".uc-divider")).toHaveAttribute("data-orientation", "vertical");
  });
});

describe("Grid", () => {
  it("caps the columns through the cell minimum", () => {
    const { container } = render(
      <Grid {...host()} columns={2}>
        <span>a</span>
        <span>b</span>
        <span>c</span>
      </Grid>,
    );
    const grid = container.firstElementChild as HTMLElement;
    expect(grid).toHaveAttribute("data-columns", "2");
    expect(grid.style.getPropertyValue("--uc-grid-min")).toBe("max(var(--uc-grid-floor), calc((100% - 10px) / 2))");
  });

  it("lets the container decide when no cap is given", () => {
    const { container } = render(
      <Grid {...host()}>
        <span>a</span>
      </Grid>,
    );
    expect((container.firstElementChild as HTMLElement).style.getPropertyValue("--uc-grid-min")).toBe("");
  });
});

describe("FactList", () => {
  it("is a description list of label and value pairs, with icons, tones and booleans drawn", () => {
    const { container } = render(
      <FactList
        {...host()}
        columns={2}
        facts={[
          { label: "Account", value: "Crumb & Kettle" },
          { label: "Mode", value: "Live", tone: "success", icon: "circle-check" },
          { label: "Verified", value: true },
          { label: "Refunds", value: false },
          { label: "Seats", value: 1240 },
          { label: "Missing", value: null },
          { label: "Bad", value: "skipped" } as never,
          { value: "no label" } as never,
        ]}
      />,
    );
    const list = container.querySelector("dl") as HTMLElement;
    expect(list).toHaveAttribute("data-columns", "2");
    expect(list.querySelectorAll("dt")).toHaveLength(7);
    expect(screen.getByText("Account").tagName).toBe("DT");
    expect(screen.getByText("Live").closest("dd")).toHaveAttribute("data-tone", "success");
    expect(screen.getByText("Live").closest("dd")?.querySelector("svg")).not.toBeNull();
    expect(screen.getByRole("img", { name: "Yes" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "No" })).toBeInTheDocument();
    expect(screen.getByText("1,240")).toHaveClass("uc-tnum");
  });
});
