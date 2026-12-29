import { useRef, useState } from "react";
import { usePressOutside } from "@/hooks/usePressOutside";

export type AgentFocusTarget = "picked-agent" | "dropped-agent" | "all-agents";

/**
 * Keeps keyboard focus in the chat list's top when picking an agent closes the picker or pressing its × removes the
 * chip, rather than letting focus drop to the page.
 */
export function focusAfterAgentChange(container: HTMLElement | null, target: AgentFocusTarget): boolean {
  if (!container) return false;
  const selectors = target === "picked-agent"
    ? ["[data-sidebar-agent-chip] button", "[data-sidebar-filter-trigger]"]
    : target === "dropped-agent"
      ? ["[data-sidebar-quick-filter]:not(:disabled)", "[data-sidebar-filter-trigger]"]
      : ["[data-sidebar-filter-trigger]"];
  for (const selector of selectors) {
    const next = container.querySelector<HTMLElement>(selector);
    if (next) {
      next.focus({ preventScroll: true });
      return true;
    }
  }
  return false;
}

/**
 * Whether the list of agents is open in the chat list's place, with the ref for it. A press outside closes it (a touch
 * on its click, so a scroll leaves it open). Choosing an agent, Escape and a route change close it from the caller.
 */
export function useAgentPickerOpen() {
  const [open, setOpen] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  usePressOutside(open, [panelRef], () => setOpen(false));
  return { open, setOpen, panelRef };
}
