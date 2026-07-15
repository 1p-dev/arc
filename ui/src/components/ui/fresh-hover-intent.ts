import { createContext, useContext } from "react";

export interface FreshHoverPointerPosition {
  clientX: number;
  clientY: number;
  pointerType?: string;
}

export interface FreshHoverIntentGate {
  accepts: (position: FreshHoverPointerPosition) => boolean;
}

export const FreshHoverIntentContext = createContext<FreshHoverIntentGate | null>(null);
const ALWAYS_ACCEPT_HOVER = () => true;

/** Normal hover applies unless a newly revealed surface provides an intent gate. */
export function useFreshHoverIntent() {
  return useContext(FreshHoverIntentContext)?.accepts ?? ALWAYS_ACCEPT_HOVER;
}
