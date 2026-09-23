import { describe, expect, it } from "vitest";
import { resolveSystemEntryToolDisable } from "../engram/runtime-policy.js";
import { normalizeSystemEntryMeta, SYSTEM_ENTRY_TYPE_VALUES, type SystemEntryType } from "../sessions/system-entry.js";
import { A2A_PAIR_CARD_TYPES } from "./contract.js";

/**
 * The seven typed entries this feature owns, and the policy each one takes.
 *
 * The case that BITES is `every A2A entry is tool-free`. The tool
 * classification governs the turn an entry STARTS, and the default is tool-free;
 * a type added to the capable set gets the session's whole tool surface. None of
 * these seven should ever start a turn at all -- three are pairing facts a
 * person has to act on, one is a delivery failure the runtime has already given
 * up on, one is a transfer outcome, one says a send has not reached the other
 * side yet, and one says somebody joined the chat -- so an entry of ours
 * appearing in that set is a mistake worth failing on rather than a preference.
 *
 * The rest is catalogue hygiene for the two this chunk added, kept beside the
 * change rather than in the shared parity test, which belongs to nobody.
 */

const A2A_ENTRY_TYPES: readonly SystemEntryType[] = [
  ...Object.values(A2A_PAIR_CARD_TYPES),
  "a2a-delivery-failed",
  "a2a-transfer",
  "a2a-undelivered",
  "a2a-chat-joined",
];

describe("the A2A system entries", () => {
  // THE ONE THAT BITES.
  it("leaves every A2A entry tool-free", () => {
    for (const inputType of A2A_ENTRY_TYPES) {
      expect(
        resolveSystemEntryToolDisable({
          agentId: "wanda",
          lane: undefined,
          inputType,
          inputDataKind: undefined,
          admission: undefined,
        }),
        `${inputType} must not start a turn with tools`,
      ).toBe(true);
    }
  });

  it("names both of this chunk's types once, in the one catalogue", () => {
    for (const type of ["a2a-delivery-failed", "a2a-transfer"] as const) {
      expect(SYSTEM_ENTRY_TYPE_VALUES.filter((value) => value === type)).toEqual([type]);
    }
  });

  it("still reads a delivery notice written before `pending` and `recovered` were retired", () => {
    // Those two states are no longer written (`conversation/delivery-state.ts`),
    // and transcripts that carry them are for ever. The reader every history
    // surface goes through knows the entry by its TYPE and passes `data`
    // through untouched, and the chat has no renderer keyed on the state, so an
    // old row is the generic system entry it always was.
    for (const state of ["pending", "recovered", "unknown", "failed"]) {
      expect(
        normalizeSystemEntryMeta({ type: "a2a-delivery-failed", severity: "info", data: { a2aDelivery: state } }),
      ).toMatchObject({ type: "a2a-delivery-failed", severity: "info", data: { a2aDelivery: state } });
    }
  });

  it("carries the whole feature's entries and no more", () => {
    // Seven. Five by the coordinator's ruling -- 01's three pairing cards and
    // this chunk's two -- `a2a-undelivered` by the operator's of 2026-09-22,
    // which is the conversation this case exists to force: a shared chat that
    // showed an outgoing row with nothing beside it had no way to say a send
    // had not reached the other side yet. And `a2a-chat-joined` by the
    // operator's team-room ruling of 2026-09-23, whose brief asks for one typed
    // line when somebody joins. An eighth means somebody added a type without
    // that conversation, before the commit rather than after it.
    expect(SYSTEM_ENTRY_TYPE_VALUES.filter((value) => value.startsWith("a2a-")).toSorted()).toEqual(
      [...A2A_ENTRY_TYPES].toSorted(),
    );
  });
});
