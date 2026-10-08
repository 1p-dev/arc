/**
 * The record's summary, for a component that draws the card's own line rather than the chat's head (a deck's line
 * under the stack, the demo's "5 results · Google search · 2 minutes ago"). The surface provides it (UiSurface.tsx);
 * outside a surface, and on a card with no summary, it is null.
 */
import { createContext } from "react";

export const CardSummaryContext = createContext<string | null>(null);
