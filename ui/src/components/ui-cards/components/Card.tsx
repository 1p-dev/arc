/**
 * Card: the surface tier (contact shadow plus glow, 17 px squircle corners).
 * A Card inside another Card takes the inner tier (the lighter inset shadow
 * and the 12 px radius), so nested surfaces read as one layered object. A Card
 * that is an item of a List is a row of that list (`data-tier="row"`): the
 * inner tier's light surface, each row on its own, as the list templates draw
 * their items (DECISIONS 44 and 46). A Card that is a cell of a Grid is a
 * tile (`data-tier="tile"`): the surface tier with a tile's tighter padding.
 * A tile that opens with its name on an overline is a stat tile, the demo's
 * figures, where a heading reads as the figure; any other keeps its Grid's
 * columns (Grid.tsx). The host renders the card's `child` reference and hands
 * it over under that name.
 */
import { createContext, useContext, type ReactNode } from "react";
import { weightStyle, type ComponentProps } from "./types";

export interface CardProps {
  child?: ReactNode;
}

const CardDepth = createContext(0);
const Listed = createContext<"list" | "grid" | false>(false);

/** Marks what it wraps as the items of a List: a Card directly inside is a row card. */
export function ListedItems({ children }: { children: ReactNode }) {
  return <Listed.Provider value="list">{children}</Listed.Provider>;
}

/** Marks what it wraps as the cells of a Grid: a Card directly inside is a tile. */
export function GridCells({ children }: { children: ReactNode }) {
  return <Listed.Provider value="grid">{children}</Listed.Provider>;
}

export default function Card({ child, children, accessibility, weight, density }: ComponentProps<CardProps>) {
  const depth = useContext(CardDepth);
  const listed = useContext(Listed);
  return (
    <CardDepth.Provider value={depth + 1}>
      <Listed.Provider value={false}>
        <section
          className="uc-card" data-view="Card"
          data-tier={listed === "list" ? "row" : listed === "grid" ? "tile" : depth > 0 ? "inner" : "surface"}
          data-density={density}
          style={weightStyle(weight)}
          aria-label={accessibility?.label}
        >
          {child ?? children}
        </section>
      </Listed.Provider>
    </CardDepth.Provider>
  );
}
