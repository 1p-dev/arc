import { describe, expect, it } from "vitest";
import {
  renderCanonicalCompactionSystemInstruction,
  renderPlayerOneCompactionRequestEnvelope,
} from "../agents/compaction-prompt.js";
import { validateV2CompactionTransport } from "./server.js";

// The dev-fake keeps its own copy of the compactor's output contract rather
// than importing the prompt, so the fake lanes check the carrier independently.
// This pins the copy to the real prompt: when the contract changed on
// 2026-10-30 (the <player-one-checkpoint> wrapper went), nothing failed short
// of a live fake lane.
describe("dev-fake compaction transport", () => {
  it.each(["initial", "update", "split_turn"] as const)("accepts the runtime's own %s compactor prompt", (variant) => {
    expect(
      validateV2CompactionTransport({
        messages: [
          { role: "system", content: renderCanonicalCompactionSystemInstruction({ variant }) },
          { role: "user", content: renderPlayerOneCompactionRequestEnvelope({ serializedConversation: "USER: hi" }) },
        ],
      }),
    ).toMatchObject({ ok: true });
  });
});
