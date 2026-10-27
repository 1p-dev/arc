/**
 * The agent applier writes only an agent id in canonical form. The card
 * writers normalise ids, so a pack naming `Engram` or `ENGRAM` would otherwise
 * pass the Engram guard and land on Engram's card (review, 2026-10-27).
 */
import { describe, expect, it } from "vitest";
import { agentApplier } from "./apply-entities.js";
import type { ApplyContext } from "./apply-types.js";

const entity = (id: string) => ({ type: "agent", id }) as Parameters<typeof agentApplier.apply>[0];
const ctx = (targetId: string) => ({ targetId, resolution: "overwrite" }) as unknown as ApplyContext;

describe("the agent applier's id", () => {
  it.each(["Engram", "ENGRAM", "Main", "my agent", "../main"])(
    "refuses %s, which is not an id this instance writes",
    async (id) => {
      await expect(agentApplier.apply(entity(id), ctx(id))).rejects.toThrow(/invalid_agent_id/);
    },
  );

  it("refuses Engram itself, as before", async () => {
    await expect(agentApplier.apply(entity("engram"), ctx("engram"))).rejects.toThrow(/protected_system_agent/);
  });
});
