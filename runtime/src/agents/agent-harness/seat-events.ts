import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { AgentHarnessSeat } from "./store.js";

export type AgentHarnessSeatChangeEvent = {
  agentId: string;
  previousSeat: AgentHarnessSeat | null;
  nextSeat: AgentHarnessSeat | null;
};

export type AgentHarnessSeatChangeListener = (event: AgentHarnessSeatChangeEvent) => Promise<void> | void;

const listeners = resolveGlobalSingleton<Set<AgentHarnessSeatChangeListener>>(
  Symbol.for("player-one.agent-harness.seat-change-listeners"),
  () => new Set(),
);

/**
 * Subscribe to `agent_harness.seat` changes written through `store.ts`.
 * Kept in its own leaf module so `acp/harness-seat.ts` can observe seat edits
 * without introducing a circular import or new export on `store.ts`.
 */
export function registerAgentHarnessSeatChangeListener(listener: AgentHarnessSeatChangeListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Notify listeners that an agent's machine-seat configuration changed. Best-effort; never throws. */
export async function notifyAgentHarnessSeatChanged(event: AgentHarnessSeatChangeEvent): Promise<void> {
  for (const listener of Array.from(listeners)) {
    try {
      await listener(event);
    } catch {
      // Updating active lock claims is best-effort and never blocks saving the harness row.
    }
  }
}
