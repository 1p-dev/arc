// The A2A operator vocabulary has two implementations with no import path
// between them: this contract, which the handlers and the schemas are built
// from, and the UI copies in ui/src/lib/a2a-connections.ts and
// ui/src/lib/a2a-refusals.ts, which the Connections page is built from. A
// method name that drifts is a button that fails at the first click; a refusal
// token that drifts is a person told nothing at the moment they needed telling.
//
// Shaped after canon/agent-execution-kind.ui-parity.test.ts, including the
// computed path: the runtime's type-check must not follow an import out of the
// package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { A2A_GRANT_DIRECTIONS, A2A_GRANT_STATES } from "../canon/a2a-grant-state.js";
import {
  A2A_HUMAN_ONLY_RPC_METHODS,
  A2A_IMPORT_UNAVAILABLE_REASONS,
  A2A_OPERATOR_REFUSAL_REASONS,
  A2A_RPC_METHODS,
} from "./contract.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiLib = path.resolve(here, "..", "..", "..", "ui", "src", "lib");

type UiConnections = {
  A2A_RPC: Record<string, string>;
  A2A_HUMAN_ONLY_RPC: readonly string[];
  A2A_GRANT_STATES: readonly string[];
  A2A_GRANT_DIRECTIONS: readonly string[];
  importedUnavailableReason: (row: { dispatchable: boolean; reason?: string }) => string | null;
};

type UiRefusals = { a2aRefusalSentence: (message: string) => string };

/**
 * Refusals the page cannot say yet.
 *
 * Named one by one so the list is visible and shrinks, and asserted to still BE
 * gaps, so it cannot rot into a list of things that were fixed years ago.
 */
const NOT_YET_IN_THE_UI = new Set<string>(["unknown_grant"]);

let connections: UiConnections;
let refusals: UiRefusals;

beforeAll(async () => {
  connections = (await import(/* @vite-ignore */ path.join(uiLib, "a2a-connections.ts"))) as UiConnections;
  refusals = (await import(/* @vite-ignore */ path.join(uiLib, "a2a-refusals.ts"))) as UiRefusals;
});

describe("the A2A contract and the UI copy agree", () => {
  it("loads both UI modules (control: the parity check has something to compare)", () => {
    expect(typeof refusals.a2aRefusalSentence).toBe("function");
    expect(Object.keys(connections.A2A_RPC).length).toBeGreaterThan(0);
  });

  it("names the same methods under the same keys", () => {
    expect(connections.A2A_RPC).toEqual({ ...A2A_RPC_METHODS });
  });

  it("agrees on which two only a person may call", () => {
    expect([...connections.A2A_HUMAN_ONLY_RPC].toSorted()).toEqual([...A2A_HUMAN_ONLY_RPC_METHODS].toSorted());
  });

  it("agrees on the grant vocabulary", () => {
    expect([...connections.A2A_GRANT_STATES]).toEqual([...A2A_GRANT_STATES]);
    expect([...connections.A2A_GRANT_DIRECTIONS]).toEqual([...A2A_GRANT_DIRECTIONS]);
  });

  it("has a sentence for every refusal the runtime can send", () => {
    for (const reason of A2A_OPERATOR_REFUSAL_REASONS) {
      if (NOT_YET_IN_THE_UI.has(reason)) {
        continue;
      }
      // The UI falls through to the runtime's own words for a token it does not
      // know, so "has a sentence" is "said something other than the token".
      expect(refusals.a2aRefusalSentence(reason), `no sentence for ${reason}`).not.toBe(reason);
    }
  });

  it("keeps the detail when it translates a refusal", () => {
    const said = refusals.a2aRefusalSentence("peer_refused: HTTP 409");
    expect(said).not.toBe("peer_refused: HTTP 409");
    expect(said).toContain("HTTP 409");
  });

  it("still cannot say the refusals on the gap list", () => {
    for (const reason of NOT_YET_IN_THE_UI) {
      expect(
        refusals.a2aRefusalSentence(reason),
        `${reason} is rendered now: take it off NOT_YET_IN_THE_UI`,
      ).toBe(reason);
    }
  });

  it("explains every reason a roster row can be undispatchable", () => {
    for (const reason of A2A_IMPORT_UNAVAILABLE_REASONS) {
      const said = connections.importedUnavailableReason({ dispatchable: false, reason });
      expect(said, `nothing said for ${reason}`).toBeTruthy();
    }
    // And says nothing when there is nothing to explain.
    expect(connections.importedUnavailableReason({ dispatchable: true })).toBeNull();
  });
});
