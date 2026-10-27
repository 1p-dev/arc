import { afterEach, beforeEach } from "vitest";
import { ensureAgentCard } from "../../src/flowdown/runtime/agent-card.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../src/player-one-db/orchestration-store.js";

/**
 * An agent's name lives on its contact card in the orchestration store
 * (`src/agents/agent-name.ts`), so a test that names an agent gives it a card.
 * Call once at the top of a test file: each test gets an empty in-memory store.
 */
export function useAgentCardStoreForTests(): void {
  beforeEach(() => {
    setOrchestrationDbPathForTests(":memory:");
  });
  afterEach(() => {
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
  });
}

/** Name agents the way the runtime does: one contact card each. */
export function nameAgentsForTests(names: Record<string, string>): void {
  for (const [agentId, name] of Object.entries(names)) {
    ensureAgentCard({ agentId, name });
  }
}
