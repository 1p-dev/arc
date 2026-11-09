import { describe, expect, it } from "vitest";
import { pairingRequestLabel } from "./channel-pairing.js";

describe("who a pairing request is from, in words", () => {
  it("prefers a handle, then a name", () => {
    expect(pairingRequestLabel({ username: "branko", firstName: "contributor" })).toBe("@branko");
    expect(pairingRequestLabel({ username: "@branko" })).toBe("@branko");
    expect(pairingRequestLabel({ firstName: "contributor", lastName: "S" })).toBe("contributor S");
    expect(pairingRequestLabel({ name: "contributor" })).toBe("contributor");
  });

  it("says nothing when it knows nothing, and never more than a line", () => {
    expect(pairingRequestLabel(undefined)).toBeUndefined();
    expect(pairingRequestLabel({ accountId: "default" })).toBeUndefined();
    expect(pairingRequestLabel({ firstName: "x".repeat(200) })).toHaveLength(80);
  });
});
