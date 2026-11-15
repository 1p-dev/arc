// The sharing vocabulary has two implementations with no import path between
// them: `types.ts`, which the service, the RPCs and the wire are built from,
// and the UI copy in ui/src/lib/sharing-vocabulary.ts, which the share dialog,
// the cards and the bell are built from. A method name that drifts is a button
// that fails at the first click; a refusal code with no sentence is a person
// told nothing when it mattered; a human-only list that drifts is a page that
// offers a call the runtime refuses (finding 6).
//
// Shaped after a2a/contract.ui-parity.test.ts, including the computed path:
// the runtime's type-check must not follow an import out of the package.

import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { SHARE_PERMISSION_ACTIONS, SHARE_TOOL_NAME } from "../canon/permission-requests-share.js";
import { SYSTEM_ENTRY_TYPE_VALUES } from "../sessions/system-entry.js";
import { SHARE_SYNC_WORDS } from "./files/sync-check.js";
import { parseShareLink, shareLinkUrl } from "./link.js";
import { isSharePeerId, shareNameKey, sharePeerId } from "./paths.js";
import { readonlyToken, readonlyUrl } from "./readonly/link.js";
import { READONLY_ROUTE_PREFIX, READONLY_WAITING_PARTS } from "./readonly/types.js";
import { SHARE_SEND_STATES } from "./sends.js";
import {
  SHARE_DOCUMENT_STATES,
  SHARE_JOIN_PATH_PREFIX,
  SHARE_KINDS,
  SHARE_MAX_MEMBERS,
  SHARE_MAX_PENDING_REQUESTS,
  SHARE_NOTE_MAX_BYTES,
  SHARE_PEER_ID_PREFIX,
  SHARE_REQUEST_ENTRY_EVENTS,
  SHARE_REQUEST_STATES,
  SHARE_ROLES,
  SHARE_RPC_REFUSALS,
  SHARE_STATES,
  SHARE_SYSTEM_ENTRY_TYPES,
  SHARE_WIRE_REFUSALS,
  SHARES_CHANGED_EVENT,
  SHARES_HUMAN_ONLY_RPC_METHODS,
  SHARES_HUMAN_WHEN_WIDENING_RPC_METHODS,
  SHARES_RPC_METHODS,
} from "./types.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiLib = path.resolve(here, "..", "..", "..", "ui", "src", "lib");

type UiVocabulary = {
  SHARE_KINDS: readonly string[];
  SHARE_ROLES: readonly string[];
  SHARE_STATES: readonly string[];
  SHARE_REQUEST_STATES: readonly string[];
  SHARE_DOCUMENT_STATES: readonly string[];
  SHARE_REQUEST_ENTRY_EVENTS: readonly string[];
  SHARE_SYSTEM_ENTRY_TYPES: readonly string[];
  SHARES_RPC_METHODS: Record<string, string>;
  SHARES_HUMAN_ONLY_RPC_METHODS: readonly string[];
  SHARES_HUMAN_WHEN_WIDENING_RPC_METHODS: readonly string[];
  SHARES_CHANGED_EVENT: string;
  SHARE_JOIN_PATH_PREFIX: string;
  SHARE_PEER_ID_PREFIX: string;
  SHARE_NOTE_MAX_BYTES: number;
  SHARE_MAX_MEMBERS: number;
  SHARE_MAX_PENDING_REQUESTS: number;
  isSharePeerId: (value: unknown) => boolean;
  isShareJoinLink: (value: unknown) => boolean;
  hasShareRefusalSentence: (code: string) => boolean;
  shareNameKey: (filename: string) => string;
  SHARE_SEND_STATES: readonly string[];
  SHARE_SYNC_STATES: readonly string[];
  SHARE_TOOL_NAME: string;
  SHARE_PERMISSION_ACTIONS: readonly string[];
  READONLY_COPY_PATH_PREFIX: string;
  READONLY_WAITING_PARTS: readonly string[];
  isReadonlyCopyLink: (value: unknown) => boolean;
};

type UiCopyBox = { a2aCopyBoxesFromToolResult: (toolName: string, result: unknown) => unknown[] };

/**
 * Refusal codes the page cannot say yet: named one by one so the list is
 * visible and shrinks, and asserted to still BE gaps.
 */
const NOT_YET_IN_THE_UI = new Set<string>([]);

let ui: UiVocabulary;
let copyBox: UiCopyBox;

beforeAll(async () => {
  ui = (await import(/* @vite-ignore */ path.join(uiLib, "sharing-vocabulary.ts"))) as UiVocabulary;
  copyBox = (await import(/* @vite-ignore */ path.join(uiLib, "a2a-copy-box.ts"))) as UiCopyBox;
});

const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

describe("the sharing vocabulary and the UI copy agree", () => {
  it("loads the UI module (control: the parity check has something to compare)", () => {
    expect(Object.keys(ui.SHARES_RPC_METHODS).length).toBeGreaterThan(0);
  });

  it("names the same methods under the same keys", () => {
    expect(ui.SHARES_RPC_METHODS).toEqual({ ...SHARES_RPC_METHODS });
  });

  it("agrees on which calls only a person may make, always or when widening (finding 6)", () => {
    expect([...ui.SHARES_HUMAN_ONLY_RPC_METHODS].toSorted()).toEqual([...SHARES_HUMAN_ONLY_RPC_METHODS].toSorted());
    expect([...ui.SHARES_HUMAN_WHEN_WIDENING_RPC_METHODS].toSorted()).toEqual(
      [...SHARES_HUMAN_WHEN_WIDENING_RPC_METHODS].toSorted(),
    );
  });

  it("agrees on the event, the entry types and the state lists", () => {
    expect(ui.SHARES_CHANGED_EVENT).toBe(SHARES_CHANGED_EVENT);
    expect([...ui.SHARE_SYSTEM_ENTRY_TYPES]).toEqual([...SHARE_SYSTEM_ENTRY_TYPES]);
    for (const type of ui.SHARE_SYSTEM_ENTRY_TYPES) {
      expect(SYSTEM_ENTRY_TYPE_VALUES as readonly string[], `${type} is in the catalogue`).toContain(type);
    }
    expect([...ui.SHARE_KINDS]).toEqual([...SHARE_KINDS]);
    expect([...ui.SHARE_ROLES]).toEqual([...SHARE_ROLES]);
    expect([...ui.SHARE_STATES]).toEqual([...SHARE_STATES]);
    expect([...ui.SHARE_REQUEST_STATES]).toEqual([...SHARE_REQUEST_STATES]);
    expect([...ui.SHARE_DOCUMENT_STATES]).toEqual([...SHARE_DOCUMENT_STATES]);
    expect([...ui.SHARE_REQUEST_ENTRY_EVENTS]).toEqual([...SHARE_REQUEST_ENTRY_EVENTS]);
  });

  it("agrees on a read-only copy's page, and draws a real copy link and no share link as one", () => {
    expect(ui.READONLY_COPY_PATH_PREFIX).toBe(`${READONLY_ROUTE_PREFIX}/`);
    const token = readonlyToken(UUID_A, 0, Buffer.alloc(32, 7)); // secret-scan-ok: derived from a fixed test secret
    expect(token).not.toBeNull();
    expect(ui.isReadonlyCopyLink(readonlyUrl("https://p1.example", token ?? ""))).toBe(true);
    expect(ui.isReadonlyCopyLink(shareLinkUrl("https://p1.example", token ?? ""))).toBe(false);
    expect(ui.isReadonlyCopyLink(`${readonlyUrl("https://p1.example", token ?? "")}?x=1`)).toBe(false);
  });

  it("agrees on what a read-only Copy can say waits for Update copy", () => {
    expect([...ui.READONLY_WAITING_PARTS]).toEqual([...READONLY_WAITING_PARTS]);
  });

  it("agrees on the states a send row can be in", () => {
    expect([...ui.SHARE_SEND_STATES]).toEqual([...SHARE_SEND_STATES]);
  });

  it("agrees on the words a copy's state against a send is said in (D17)", () => {
    expect([...ui.SHARE_SYNC_STATES]).toEqual([...SHARE_SYNC_WORDS]);
  });

  it("agrees on the caps the page checks before it asks", () => {
    expect(ui.SHARE_NOTE_MAX_BYTES).toBe(SHARE_NOTE_MAX_BYTES);
    expect(ui.SHARE_MAX_MEMBERS).toBe(SHARE_MAX_MEMBERS);
    expect(ui.SHARE_MAX_PENDING_REQUESTS).toBe(SHARE_MAX_PENDING_REQUESTS);
  });

  it("names the share tool and the widening actions its approval card carries as the canon does (D7)", () => {
    expect(ui.SHARE_TOOL_NAME).toBe(SHARE_TOOL_NAME);
    expect([...ui.SHARE_PERMISSION_ACTIONS]).toEqual([...SHARE_PERMISSION_ACTIONS]);
  });

  it("reads a share member's peer id as the runtime writes it", () => {
    expect(ui.SHARE_PEER_ID_PREFIX).toBe(SHARE_PEER_ID_PREFIX);
    const corpus: unknown[] = [
      sharePeerId(UUID_A, UUID_B),
      `share:${UUID_A}`,
      `share:${UUID_A}:${UUID_B}:extra`,
      `share:${UUID_A.toUpperCase()}:${UUID_B}`,
      `a2a:${UUID_A}:${UUID_B}`,
      "share::",
      "",
      42,
      null,
    ];
    for (const value of corpus) {
      expect(ui.isSharePeerId(value), String(value)).toBe(isSharePeerId(value));
    }
    expect(ui.isSharePeerId(sharePeerId(UUID_A, UUID_B))).toBe(true);
  });

  it("draws only links the runtime would read, outside test mode (finding 22)", () => {
    expect(ui.SHARE_JOIN_PATH_PREFIX).toBe(SHARE_JOIN_PATH_PREFIX);
    const token = "AbCdEfGhIjKlMnOpQrStUv_-0123"; // secret-scan-ok: a made-up token of the right shape
    const corpus = [
      shareLinkUrl("https://mai.example", token),
      `${shareLinkUrl("https://mai.example", token)}?agent=mai`,
      `${shareLinkUrl("https://mai.example", token)}?agent=mai&x=1`,
      `${shareLinkUrl("https://mai.example", token)}?agent=`,
      `${shareLinkUrl("https://mai.example", token)}?agent`,
      `${shareLinkUrl("https://mai.example", token)}?x=1`,
      `${shareLinkUrl("https://mai.example", token)}#frag`,
      `${shareLinkUrl("https://mai.example", token)}/ask`,
      shareLinkUrl("http://mai.example", token),
      shareLinkUrl("https://user:pw@mai.example", token), // pii-ok: credentials in a test link, not an address
      "https://mai.example/__a2a__/share/" + token,
      "https://mai.example/__a2a__/join/short",
      `${shareLinkUrl("https://mai.example", token)}\nhttps://evil.example`,
      "javascript:alert(1)",
    ];
    for (const value of corpus) {
      expect(ui.isShareJoinLink(value), value).toBe(parseShareLink(value, { allowPlainHttp: false }).ok);
    }
  });

  it("folds a filename to the same key the runtime's name_taken check uses (D4)", () => {
    const corpus = ["Agreement.md", "agreement.md", "Cafe\u0301.md", "Caf\u00e9.md", "ÉTÉ.txt", "İstanbul.md", "ß.md"];
    for (const name of corpus) {
      expect(ui.shareNameKey(name), name).toBe(shareNameKey(name));
    }
  });

  it("has a sentence for every refusal code the runtime can send", () => {
    for (const code of [...SHARE_RPC_REFUSALS, ...SHARE_WIRE_REFUSALS]) {
      if (NOT_YET_IN_THE_UI.has(code)) {
        continue;
      }
      expect(ui.hasShareRefusalSentence(code), `no sentence for ${code}`).toBe(true);
    }
  });

  it("still cannot say the refusals on the gap list", () => {
    for (const code of NOT_YET_IN_THE_UI) {
      expect(ui.hasShareRefusalSentence(code), `${code} is worded now: take it off NOT_YET_IN_THE_UI`).toBe(false);
    }
  });

  it("the copy-box reader answers nothing for the share tool, even with a marker line (finding 28)", () => {
    const line = `[[oc:a2a-copy]]${JSON.stringify({ kind: "share_link", value: shareLinkUrl("https://mai.example", "AbCdEfGhIjKlMnOpQrSt") })}`;
    expect(copyBox.a2aCopyBoxesFromToolResult(SHARE_TOOL_NAME, line)).toEqual([]);
    expect(copyBox.a2aCopyBoxesFromToolResult(SHARE_TOOL_NAME, { content: [{ type: "text", text: line }] })).toEqual(
      [],
    );
  });
});
