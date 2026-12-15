import { describe, expect, it } from "vitest";
import { pairingRequestLabel } from "./channel-pairing.js";

describe("who a pairing request is from, in words", () => {
  it("prefers a handle, then a name", () => {
    expect(pairingRequestLabel({ username: "alex", firstName: "Alex" })).toBe("@alex");
    expect(pairingRequestLabel({ username: "@alex" })).toBe("@alex");
    expect(pairingRequestLabel({ firstName: "Alex", lastName: "S" })).toBe("Alex S");
    expect(pairingRequestLabel({ name: "Alex" })).toBe("Alex");
  });

  it("says nothing when it knows nothing, and never more than a line", () => {
    expect(pairingRequestLabel(undefined)).toBeUndefined();
    expect(pairingRequestLabel({ accountId: "default" })).toBeUndefined();
    expect(pairingRequestLabel({ firstName: "x".repeat(200) })).toHaveLength(80);
  });
});
