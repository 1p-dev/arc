import { describe, expect, it } from "vitest";
import {
  isContactOrigin,
  isMessageOrigin,
  MESSAGE_ORIGINS,
  moreOutsideOrigin,
  originToRecord,
  resolveTurnOrigin,
  turnIsInside,
  turnProvenanceStamp,
} from "./message-origin.js";
import { isOutsideTurn } from "./turn-use-context.js";

const TRUSTED = { origin: "trusted", passedOn: true } as const;

describe("the origin of a trusted contact's message", () => {
  it("is a person outside, for every rule that asks", () => {
    expect(isMessageOrigin("trusted")).toBe(true);
    expect(isContactOrigin("trusted")).toBe(true);
    expect(turnIsInside(TRUSTED)).toBe(false);
    expect(isOutsideTurn(TRUSTED)).toBe(true);
  });

  it("is kept in every merge, whichever side it is on", () => {
    for (const other of MESSAGE_ORIGINS) {
      expect(moreOutsideOrigin("trusted", other), other).toBe("trusted");
      expect(moreOutsideOrigin(other, "trusted"), other).toBe("trusted");
    }
  });

  it("travels with what its turn sends, starts and is continued by", () => {
    expect(turnProvenanceStamp(TRUSTED).origin).toBe("trusted");
    expect(originToRecord(TRUSTED)).toBe("trusted");
    const continued = resolveTurnOrigin({
      fromAnotherSession: false,
      systemEntry: true,
      lastTurnOrigin: "trusted",
      lastTurnRecorded: true,
      entry: { senderIsOwner: true },
    });
    expect(continued.origin).toBe("trusted");
  });
});
