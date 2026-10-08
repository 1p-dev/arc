/**
 * What a list template's rows need from the components (DECISIONS 44 and 46):
 * a Card listed in a List is a row card on its own light surface; a part one
 * item lacks, in a row bound to parts others have, draws nothing (no empty
 * line, pill, link or toggle); and an item without a picture keeps the
 * thumbnail's box so the rows line up.
 */
import { render, screen } from "@testing-library/react";
import Badge from "./Badge";
import Card from "./Card";
import Disclosure from "./Disclosure";
import Grid from "./Grid";
import Image from "./Image";
import Link from "./Link";
import List from "./List";
import Text from "./Text";
import { host } from "./test-host";

describe("a Card listed in a List", () => {
  it("is a row card, and a Card inside the row is inner again", () => {
    const { container } = render(
      <List {...host()}>
        <Card {...host()}>
          <span>Villa Bologna</span>
          <Card {...host()}>
            <span>nested</span>
          </Card>
        </Card>
        <Card {...host()}>
          <span>Coogi’s</span>
        </Card>
      </List>,
    );
    const cards = container.querySelectorAll("section.uc-card");
    expect([...cards].map((card) => card.getAttribute("data-tier"))).toEqual(["row", "inner", "row"]);
  });

  it("is a tile in a Grid (the demo's stat tiles), and a Card inside the tile is inner again", () => {
    const { container } = render(
      <Grid {...host()}>
        <Card {...host()}>
          <span>Photos</span>
          <Card {...host()}>
            <span>nested</span>
          </Card>
        </Card>
        <Card {...host()}>
          <span>Pages</span>
        </Card>
      </Grid>,
    );
    expect([...container.querySelectorAll("section.uc-card")].map((card) => card.getAttribute("data-tier"))).toEqual(["tile", "inner", "tile"]);
  });

  it("stays the surface tier outside a List, and inner inside another Card", () => {
    const { container } = render(
      <Card {...host()}>
        <Card {...host()}>
          <span>inner</span>
        </Card>
      </Card>,
    );
    expect([...container.querySelectorAll("section.uc-card")].map((card) => card.getAttribute("data-tier"))).toEqual(["surface", "inner"]);
  });
});

describe("a part an item does not have", () => {
  it("draws no Text for an empty or missing text", () => {
    const { container } = render(
      <>
        <Text {...host()} text={undefined as never} />
        <Text {...host()} text="" variant="caption" />
        <Text {...host()} text="   " variant="h4" />
      </>,
    );
    expect(container.innerHTML).toBe("");
  });

  it("draws no empty Badge, but keeps a busy one and one with an icon", () => {
    const { container } = render(<Badge {...host()} label={undefined as never} />);
    expect(container.innerHTML).toBe("");
    render(<Badge {...host()} label="" busy />);
    expect(document.querySelector(".uc-badge[data-busy]")).not.toBeNull();
  });

  it("draws no Link without an address or a label", () => {
    const { container } = render(<Link {...host()} href={undefined as never} label={undefined} />);
    expect(container.innerHTML).toBe("");
  });

  it("draws no Disclosure toggle without a summary, so a row with nothing more shows no empty Details", () => {
    const { container } = render(<Disclosure {...host()} summary={undefined as never} child={<p>hours</p>} />);
    expect(container.innerHTML).toBe("");
    render(<Disclosure {...host()} summary="Details" child={<p>Every day 12:00 to 23:00</p>} />);
    expect(screen.getByRole("button", { name: /Details/ })).toBeInTheDocument();
  });
});

describe("a thumbnail", () => {
  it("keeps its box when the item has no picture, silent to a screen reader", () => {
    const { container } = render(<Image {...host()} url={undefined as never} description="Tern" variant="smallFeature" />);
    const figure = container.querySelector("figure.uc-figure") as HTMLElement;
    expect(figure).toHaveAttribute("data-variant", "smallFeature");
    expect(figure).toHaveAttribute("data-empty", "true");
    expect(figure).toHaveAttribute("aria-hidden", "true");
    expect(figure.querySelector(".uc-img-box")).not.toBeNull();
    expect(figure.querySelector("img, [role='img']")).toBeNull();
  });

  it("draws no thumbnail at all for a refused picture: no grey box, no words squeezed into it (the live hotels check)", () => {
    const { container } = render(<Image {...host()} url="http://example.com/a.jpg" description="Villa Bologna" variant="smallFeature" />);
    expect(container.innerHTML).toBe("");
    expect(screen.queryByText("Villa Bologna")).toBeNull();
  });
});
