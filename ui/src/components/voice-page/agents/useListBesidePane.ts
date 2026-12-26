import { useEffect, useState } from "react";

/** Tailwind's `lg`, from which the Agents tab draws its list and an agent's pane side by side. */
const SIDE_BY_SIDE_FROM = 1024;

/** Whether the list and the pane stand side by side. Below that they take turns, so no agent is open until one is chosen. */
export function useListBesidePane(): boolean {
  const [beside, setBeside] = useState(() => window.innerWidth >= SIDE_BY_SIDE_FROM);
  useEffect(() => {
    const query = window.matchMedia(`(min-width: ${SIDE_BY_SIDE_FROM}px)`);
    const onChange = () => setBeside(window.innerWidth >= SIDE_BY_SIDE_FROM);
    query.addEventListener("change", onChange);
    onChange();
    return () => query.removeEventListener("change", onChange);
  }, []);
  return beside;
}
