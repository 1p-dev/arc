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
  A2A_MANAGEMENT_TOOL_NAME,
  A2A_OPERATOR_REFUSAL_REASONS,
  A2A_RPC_METHODS,
  A2A_TOOL_COPY_KINDS,
  A2A_TOOL_COPY_MARKER,
  a2aToolCopyBoxLine,
  type A2aToolCopyBox,
} from "./contract.js";
import { A2A_DISPLAY_NAME_MAX_CHARS, A2A_PEER_LABEL_MAX_CHARS, A2A_SHARE_DESCRIPTION_MAX_CHARS } from "./peer-text.js";
import { A2A_NEUTRAL_SHARE_NAME } from "./profile/share-profile.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiLib = path.resolve(here, "..", "..", "..", "ui", "src", "lib");

type UiConnections = {
  A2A_RPC: Record<string, string>;
  A2A_HUMAN_ONLY_RPC: readonly string[];
  A2A_GRANT_STATES: readonly string[];
  A2A_GRANT_DIRECTIONS: readonly string[];
  A2A_SHARE_NAME_MAX_CHARS: number;
  A2A_SHARE_DESCRIPTION_MAX_CHARS: number;
  A2A_PEER_LABEL_MAX_CHARS: number;
  A2A_NEUTRAL_SHARE_NAME: string;
  importedUnavailableReason: (row: { dispatchable: boolean; reason?: string }) => string | null;
};

type UiRefusals = { a2aRefusalSentence: (message: string) => string };

type UiCopyBox = {
  A2A_TOOL_NAME: string;
  A2A_TOOL_COPY_MARKER: string;
  A2A_TOOL_COPY_KINDS: readonly string[];
  a2aCopyBoxesFromToolResult: (toolName: string, result: unknown) => A2aToolCopyBox[];
};

/**
 * Refusals the page cannot say yet.
 *
 * Named one by one so the list is visible and shrinks, and asserted to still BE
 * gaps, so it cannot rot into a list of things that were fixed years ago.
 */
const NOT_YET_IN_THE_UI = new Set<string>([]);

let connections: UiConnections;
let refusals: UiRefusals;
let copyBox: UiCopyBox;

beforeAll(async () => {
  connections = (await import(/* @vite-ignore */ path.join(uiLib, "a2a-connections.ts"))) as UiConnections;
  refusals = (await import(/* @vite-ignore */ path.join(uiLib, "a2a-refusals.ts"))) as UiRefusals;
  copyBox = (await import(/* @vite-ignore */ path.join(uiLib, "a2a-copy-box.ts"))) as UiCopyBox;
});

describe("the A2A contract and the UI copy agree", () => {
  it("loads both UI modules (control: the parity check has something to compare)", () => {
    expect(typeof refusals.a2aRefusalSentence).toBe("function");
    expect(Object.keys(connections.A2A_RPC).length).toBeGreaterThan(0);
  });

  it("names the same methods under the same keys", () => {
    expect(connections.A2A_RPC).toEqual({ ...A2A_RPC_METHODS });
  });

  it("agrees on which calls only a person may make", () => {
    expect([...connections.A2A_HUMAN_ONLY_RPC].toSorted()).toEqual([...A2A_HUMAN_ONLY_RPC_METHODS].toSorted());
  });

  it("agrees on how long a share profile's two fields may be", () => {
    // The boxes on the publish step carry `maxLength`, so a person cannot type
    // past what the runtime will keep. A UI number that drifted above the
    // runtime's would refuse at the server with the caret already past the end
    // of what it would have stored; one that drifted below would stop somebody
    // mid-sentence for no reason.
    expect(connections.A2A_SHARE_NAME_MAX_CHARS).toBe(A2A_DISPLAY_NAME_MAX_CHARS);
    expect(connections.A2A_SHARE_DESCRIPTION_MAX_CHARS).toBe(A2A_SHARE_DESCRIPTION_MAX_CHARS);
    // And the rename box on a connection, for the same reason.
    expect(connections.A2A_PEER_LABEL_MAX_CHARS).toBe(A2A_PEER_LABEL_MAX_CHARS);
  });

  it("agrees on what a card says when nobody wrote a name", () => {
    // The two have to be the same string for a reason beyond tidiness: the
    // neutral name is what an UNKNOWN token answers with, so a UI that drew a
    // different placeholder would make a revoked link visibly different from a
    // live one whose operator wrote no profile.
    expect(connections.A2A_NEUTRAL_SHARE_NAME).toBe(A2A_NEUTRAL_SHARE_NAME);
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
      expect(refusals.a2aRefusalSentence(reason), `${reason} is rendered now: take it off NOT_YET_IN_THE_UI`).toBe(
        reason,
      );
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

  it("agrees on the line the chat draws as a copy box, and the chat reads the line this side writes", () => {
    expect(copyBox.A2A_TOOL_NAME).toBe(A2A_MANAGEMENT_TOOL_NAME);
    expect(copyBox.A2A_TOOL_COPY_MARKER).toBe(A2A_TOOL_COPY_MARKER);
    expect([...copyBox.A2A_TOOL_COPY_KINDS]).toEqual([...A2A_TOOL_COPY_KINDS]);
    // Not two constants compared: a line WRITTEN by the runtime's owner, READ
    // by the ui's reader, for every kind, as history hands it over (the text
    // blocks joined by newlines).
    for (const kind of A2A_TOOL_COPY_KINDS) {
      const box: A2aToolCopyBox = { kind, value: `value-for-${kind}`, expiresAtMs: 1_790_000_000_000 };
      const result = `Words for the model.\n${a2aToolCopyBoxLine(box)}`;
      expect(copyBox.a2aCopyBoxesFromToolResult(A2A_MANAGEMENT_TOOL_NAME, result)).toEqual([box]);
    }
  });
});
