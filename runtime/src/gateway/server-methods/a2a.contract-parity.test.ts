import { describe, expect, it } from "vitest";
import { A2A_RPC_METHODS } from "../../a2a/contract.js";
import { a2aHandlers } from "./a2a.js";

/**
 * The contract names the methods; this file implements them. The handler map
 * has to use literal keys, because a computed key defeats its index signature
 * and every parameter in the file loses its type, so the two are compared here
 * rather than shared by construction.
 *
 * The case that bites is `implements every method the contract names`: a UI
 * lane is building against `A2A_RPC_METHODS` right now, and a name it can see
 * with no handler behind it is a button that fails at the first click.
 */

/** Named in the contract and deliberately not built yet. Empty is the goal. */
const NOT_YET_IMPLEMENTED = new Set<string>([A2A_RPC_METHODS.importedRemove]);

describe("the A2A handlers and the contract", () => {
  it("implements every method the contract names", () => {
    const contract = Object.values(A2A_RPC_METHODS).filter((name) => !NOT_YET_IMPLEMENTED.has(name));
    expect(Object.keys(a2aHandlers).toSorted()).toEqual(contract.toSorted());
  });

  it("registers no method the contract does not name", () => {
    const named = new Set<string>(Object.values(A2A_RPC_METHODS));
    for (const method of Object.keys(a2aHandlers)) {
      expect(named.has(method), `${method} is registered but not in the contract`).toBe(true);
    }
  });

  it("does not advertise an unbuilt method as available", () => {
    // The gateway's advertised list is asserted to equal the registered
    // handlers, so this is the earlier, clearer failure for the same mistake.
    for (const method of NOT_YET_IMPLEMENTED) {
      expect(Object.keys(a2aHandlers)).not.toContain(method);
    }
  });
});
