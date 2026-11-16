import { useRef, useState } from "react";
import { usePressOutside } from "@/hooks/usePressOutside";

/**
 * Whether the agent switcher's list is open in the chat list's place, with
 * the refs for the switcher's trigger and the list. A press outside both
 * closes it (a touch on its click, so a scroll leaves it open). The trigger's
 * own press is left to its click, which toggles, so it never closes and
 * reopens. Choosing an agent and a route change close it from the caller.
 */
export function useAgentPickerOpen() {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  usePressOutside(open, [triggerRef, panelRef], () => setOpen(false));
  return { open, setOpen, triggerRef, panelRef };
}
