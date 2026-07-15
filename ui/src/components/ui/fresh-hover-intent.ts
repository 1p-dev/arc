import { createContext, useContext } from "react";

export interface FreshHoverPointerPosition {
  clientX: number;
  clientY: number;
  pointerType?: string;
}

export interface ExclusiveHoverHelpGroup {
  activate: (id: string, close: () => void) => void;
  deactivate: (id: string) => void;
}

export interface FreshHoverIntentGate {
  accepts: (position: FreshHoverPointerPosition) => boolean;
  exclusiveHelp: ExclusiveHoverHelpGroup;
  hoverDelayMs?: number;
}

export const FreshHoverIntentContext = createContext<FreshHoverIntentGate | null>(null);
const ALWAYS_ACCEPT_HOVER = () => true;

/** Normal hover applies unless a newly revealed surface provides an intent gate. */
export function useFreshHoverIntent() {
  return useContext(FreshHoverIntentContext)?.accepts ?? ALWAYS_ACCEPT_HOVER;
}

/** Uses the revealed surface's help delay without changing tooltips elsewhere. */
export function useFreshHoverDelay(defaultDelayMs: number) {
  return useContext(FreshHoverIntentContext)?.hoverDelayMs ?? defaultDelayMs;
}

/** Coordinates help surfaces within one revealed control group. */
export function useExclusiveHoverHelp() {
  return useContext(FreshHoverIntentContext)?.exclusiveHelp ?? null;
}
