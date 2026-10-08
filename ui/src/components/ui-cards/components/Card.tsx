/**
 * Card: the surface tier (contact shadow plus glow, 17 px squircle corners).
 * A Card inside another Card takes the inner tier (the lighter inset shadow
 * and the 12 px radius), so nested surfaces read as one layered object. The
 * host renders the card's `child` reference and hands it over under that name.
 */
import { createContext, useContext, type ReactNode } from "react";
import { weightStyle, type ComponentProps } from "./types";

export interface CardProps {
  child?: ReactNode;
}

const CardDepth = createContext(0);

export default function Card({ child, children, accessibility, weight, density }: ComponentProps<CardProps>) {
  const depth = useContext(CardDepth);
  return (
    <CardDepth.Provider value={depth + 1}>
      <section
        className="uc-card" data-view="Card"
        data-tier={depth > 0 ? "inner" : "surface"}
        data-density={density}
        style={weightStyle(weight)}
        aria-label={accessibility?.label}
      >
        {child ?? children}
      </section>
    </CardDepth.Provider>
  );
}
