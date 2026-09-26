import { describe, expect, it } from "vitest";
import { createA2aConnectionsTool } from "../agents/tools/a2a-connections.js";
import { ProtocolSchemas } from "../gateway/protocol/schema/protocol-schemas.js";
import { SYSTEM_ENTRY_TYPE_VALUES } from "../sessions/system-entry.js";
import {
  A2A_HUMAN_ONLY_RPC_METHODS,
  A2A_MANAGEMENT_TOOL_ACTIONS,
  A2A_MANAGEMENT_TOOL_NAME,
  A2A_PAIR_CARD_TYPES,
  A2A_RPC_METHODS,
  isHumanOnlyA2aRpcMethod,
} from "./contract.js";

/**
 * The contract a separate UI lane builds against, pinned before either side
 * exists.
 *
 * The case that BITES is `no schema outside the code result and the approve
 * params mentions a code`: it walks every registered A2A schema looking for the
 * field, so a later hand that adds `code` to a list result -- to save the UI a
 * round trip, which is exactly how it would happen -- turns this red instead of
 * quietly putting a pairing code in a response a log can keep.
 *
 * The second is `the management tool has no action that enters a code, and no
 * argument that carries one`. That property lives in the ARGUMENT UNION and the
 * PARAMETER SCHEMA rather than in a handler check, because an action that does
 * not exist cannot be reached by a model that has been argued into trying. An
 * agent may SHOW the code of a request this instance made and may finish the
 * import (operator ruling, 2026-09-21); entering a code is the one thing left.
 */

/** Every A2A schema the protocol registry knows, by name. */
function a2aSchemas(): Array<[string, unknown]> {
  return Object.entries(ProtocolSchemas).filter(([name]) => name.startsWith("A2a"));
}

/** Property names anywhere inside a schema, however deeply nested. */
function propertyNames(schema: unknown, found = new Set<string>()): Set<string> {
  if (!schema || typeof schema !== "object") {
    return found;
  }
  const node = schema as Record<string, unknown>;
  const properties = node.properties;
  if (properties && typeof properties === "object") {
    for (const [key, value] of Object.entries(properties as Record<string, unknown>)) {
      found.add(key);
      propertyNames(value, found);
    }
  }
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        propertyNames(item, found);
      }
    } else if (value && typeof value === "object" && value !== properties) {
      propertyNames(value, found);
    }
  }
  return found;
}

describe("the A2A operator surface", () => {
  it("registers a schema for every call (control: the walk has something to walk)", () => {
    const names = a2aSchemas().map(([name]) => name);
    expect(names.length).toBeGreaterThan(20);
    for (const method of Object.values(A2A_RPC_METHODS)) {
      // Every method name has at least a params schema under a matching name.
      const suffix = method
        .split(".")
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join("")
        .replace(/^A2a/, "A2a");
      expect(names.some((name) => name.startsWith(suffix))).toBe(true);
    }
  });

  it("names every method under the a2a family", () => {
    for (const method of Object.values(A2A_RPC_METHODS)) {
      expect(method).toMatch(/^a2a\.[a-z][A-Za-z.]*$/);
    }
    // No two operations share a name.
    const names = Object.values(A2A_RPC_METHODS);
    expect(new Set(names).size).toBe(names.length);
  });

  // THE ONE THAT BITES.
  it("mentions a code in no schema outside the code result and the approve params", () => {
    const allowed = new Set(["A2aPairCodeParams", "A2aPairCodeResult", "A2aPairApproveParams"]);
    for (const [name, schema] of a2aSchemas()) {
      if (allowed.has(name)) {
        continue;
      }
      const properties = propertyNames(schema);
      expect(properties.has("code"), `${name} must not carry a code`).toBe(false);
      // Nor anything made FROM one. Under pairing wire 4 the code is a secret
      // and the two proofs are MACs under it: neither belongs to a page or a
      // tool, and a schema that named one would be a row that leaked it.
      for (const derived of ["secret", "proof", "requesterProof", "ownerProof"]) {
        expect(properties.has(derived), `${name} must not carry a ${derived}`).toBe(false);
      }
    }
  });

  it("carries a code in exactly one result and exactly one params", () => {
    // One way out (a request THIS instance made) and one way in (a person types it).
    const withCode = a2aSchemas()
      .filter(([, schema]) => propertyNames(schema).has("code"))
      .map(([name]) => name)
      .toSorted();
    expect(withCode).toEqual(["A2aPairApproveParams", "A2aPairCodeResult"]);
  });

  it("keeps the peer's public key off the operator surface", () => {
    // The key id identifies a peer for a person. The key itself invites a
    // caller to use it somewhere the store has not approved.
    for (const [name, schema] of a2aSchemas()) {
      expect(propertyNames(schema).has("publicKey"), `${name} must not carry a public key`).toBe(false);
    }
  });

  it("marks the calls only a person may make, and no others", () => {
    // ENTERING a code. Operator ruling, 2026-09-21: "the only thing they cant
    // do is enter the code - that's the ONLY stage that requires a manual step".
    // The open confirmation click left with the click itself on 2026-09-26.
    expect([...A2A_HUMAN_ONLY_RPC_METHODS]).toEqual(["a2a.pair.approve"]);
    expect(isHumanOnlyA2aRpcMethod(A2A_RPC_METHODS.pairApprove)).toBe(true);
    // Showing the code of a request this instance made, and finishing the
    // import, left the list with that ruling.
    expect(isHumanOnlyA2aRpcMethod(A2A_RPC_METHODS.pairCode)).toBe(false);
    expect(isHumanOnlyA2aRpcMethod(A2A_RPC_METHODS.pairClaim)).toBe(false);
    expect(isHumanOnlyA2aRpcMethod(A2A_RPC_METHODS.pairList)).toBe(false);
    // OPENING A PUBLIC LINK IS NOT A PERSON'S ANY MORE (operator ruling,
    // 2026-09-20): "the sandboxed public share must not need approval".
    expect(isHumanOnlyA2aRpcMethod(A2A_RPC_METHODS.openCreate)).toBe(false);
    // Nor is changing its limits, resuming it or rotating its address; a limit
    // is the operator's choice now, not a lever the platform holds.
    expect(isHumanOnlyA2aRpcMethod(A2A_RPC_METHODS.openUpdate)).toBe(false);
    expect(isHumanOnlyA2aRpcMethod(A2A_RPC_METHODS.openResume)).toBe(false);
    expect(isHumanOnlyA2aRpcMethod(A2A_RPC_METHODS.openRotate)).toBe(false);
    // And stopping one must never wait for a person.
    expect(isHumanOnlyA2aRpcMethod(A2A_RPC_METHODS.openSuspend)).toBe(false);
  });

  // The pair of them, stated together, because the whole defect was that ONE
  // call both reported and imported.
  it("keeps reporting the peer's answer separate from acting on it", () => {
    // The page runs this on a beat, so it must never be a person's act, and
    // its result cannot carry a roster row: it is not an import.
    expect(isHumanOnlyA2aRpcMethod(A2A_RPC_METHODS.pairPoll)).toBe(false);
    const poll = ProtocolSchemas.A2aPairPollResult as { properties?: Record<string, unknown> };
    expect(Object.keys(poll.properties ?? {})).toEqual(["state"]);
  });
});

describe("the management tool", () => {
  it("is named without a prefix", () => {
    expect(A2A_MANAGEMENT_TOOL_NAME).toBe("a2a_connections");
    // And the tool itself carries the same name as a LITERAL, because the
    // reachability inventory in platform-tests reads tool factories with the
    // TypeScript AST and cannot follow an imported constant. The copy is here
    // to be pinned, not to be a second owner.
    expect(createA2aConnectionsTool().name).toBe(A2A_MANAGEMENT_TOOL_NAME);
    expect(A2A_MANAGEMENT_TOOL_NAME).not.toMatch(/^oc_/);
  });

  // THE SECOND ONE THAT BITES.
  it("has no action that enters a code, and no argument that carries one", () => {
    for (const action of A2A_MANAGEMENT_TOOL_ACTIONS) {
      expect(action).not.toMatch(/approve|confirm|enter|accept|reject/i);
    }
    expect([...A2A_MANAGEMENT_TOOL_ACTIONS].toSorted()).toEqual([
      // FINISHES an import this instance asked for, once the other side has
      // entered the code. It asks their instance again and imports nothing on
      // `pending`.
      "claim",
      // SHOWS the code of a request THIS instance made. Never an incoming
      // one's, whose row holds a hash.
      "code",
      "forget",
      "inspect",
      // MAKES a link for another connection to join the hosted chat the agent
      // is in. It grants no access: only a live grant for the agent can use it.
      "invite",
      // JOINS a chat another installation hosts, over a grant this one holds.
      "join",
      "list",
      // OPENS an open publication, in one step and with no approval (operator
      // ruling, 2026-09-20).
      "open",
      // The five open verbs, prefixed so a model cannot `close` a public link
      // meaning to `revoke` a grant or `unpublish` a publication: three
      // different things that end in similar words.
      "open_close",
      "open_resume",
      "open_rotate",
      "open_suspend",
      "open_update",
      "publish",
      // NAMES a connection here. The name never leaves this instance.
      "rename",
      "request",
      "revoke",
      "unpublish",
    ]);
    // The schema a model is shown has nowhere to put a code, and refuses what
    // it does not name. A `code` ARGUMENT is how an `approve` would arrive if
    // somebody added one, so it is the argument that is pinned absent.
    const parameters = createA2aConnectionsTool().parameters;
    expect(parameters.additionalProperties).toBe(false);
    const names = Object.keys(parameters.properties);
    expect(names).toContain("requestId");
    for (const name of names) {
      expect(name, `${name} looks like a way to hand the tool a code`).not.toMatch(/code|sas|secret|pin\b/i);
    }
    expect(parameters.properties.action.enum).toEqual([...A2A_MANAGEMENT_TOOL_ACTIONS]);
  });
});

describe("the pairing cards", () => {
  it("names three types the catalogue already has", () => {
    for (const type of Object.values(A2A_PAIR_CARD_TYPES)) {
      expect(SYSTEM_ENTRY_TYPE_VALUES).toContain(type);
    }
  });
});
