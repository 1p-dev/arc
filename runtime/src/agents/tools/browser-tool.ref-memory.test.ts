import { afterEach, describe, expect, it } from "vitest";
import {
  clearRememberedTabSnapshots,
  forgetTabSnapshot,
  getRememberedTabSnapshot,
  remapActRequestRefs,
  rememberTabSnapshot,
  resetRememberedTabSnapshotsForTests,
} from "./browser-tool.ref-memory.js";

const NODE = "sidekick-chrome-1";
const CHAT_A = "agent:main:aa:chat-a";
const CHAT_B = "agent:main:aa:chat-b";
const URL = "http://127.0.0.1:8174/tabs.html?tab=3";

const SNAPSHOT_BEFORE = [
  '- heading "Invoice" [level=1] [ref=e1]',
  '- button "Approve" [ref=e20]',
  '- button "Query with supplier" [ref=e21]',
  '- textbox "Notes" [ref=e22]: SECRET-VALUE-NOT-STORED',
].join("\n");

const SNAPSHOT_SHIFTED = [
  '- heading "Invoice" [level=1] [ref=e2]',
  '- button "Approve" [ref=e25]',
  '- button "Query with supplier" [ref=e26]',
  '- textbox "Notes" [ref=e27]: other',
].join("\n");

describe("browser-tool.ref-memory", () => {
  afterEach(() => {
    resetRememberedTabSnapshotsForTests();
  });

  it("remaps a ref when the URL is unchanged and one unique identity matches, even when ref numbers shift", () => {
    rememberTabSnapshot({ sessionKey: CHAT_A, nodeId: NODE, targetId: "3", url: URL, snapshot: SNAPSHOT_BEFORE });
    const remembered = getRememberedTabSnapshot({ sessionKey: CHAT_A, nodeId: NODE, targetId: "3" });
    // Input values are stripped by buildLocateCandidates and never stored.
    expect(remembered?.byRef.get("e22")?.label).toBe("Notes");
    expect(JSON.stringify([...(remembered?.byRef.entries() ?? [])])).not.toContain("SECRET-VALUE");

    const remapped = remapActRequestRefs({
      body: { kind: "click", ref: "e20", targetId: "3" },
      remembered,
      freshUrl: URL,
      freshSnapshot: SNAPSHOT_SHIFTED,
    });
    expect(remapped).toEqual({ kind: "click", ref: "e25", targetId: "3" });
  });

  it("remaps every ref in a batch and fails closed if any step cannot be matched uniquely", () => {
    rememberTabSnapshot({ sessionKey: CHAT_A, nodeId: NODE, targetId: "3", url: URL, snapshot: SNAPSHOT_BEFORE });
    const remembered = getRememberedTabSnapshot({ sessionKey: CHAT_A, nodeId: NODE, targetId: "3" });

    const ok = remapActRequestRefs({
      body: {
        kind: "batch",
        stopOnError: true,
        targetId: "3",
        actions: [
          { kind: "type", ref: "e22", text: "checked" },
          { kind: "click", ref: "e20" },
        ],
      },
      remembered,
      freshUrl: URL,
      freshSnapshot: SNAPSHOT_SHIFTED,
    });
    expect(ok).toEqual({
      kind: "batch",
      stopOnError: true,
      targetId: "3",
      actions: [
        { kind: "type", ref: "e27", text: "checked" },
        { kind: "click", ref: "e25" },
      ],
    });

    const missingOne = remapActRequestRefs({
      body: {
        kind: "batch",
        actions: [
          { kind: "type", ref: "e22", text: "checked" },
          { kind: "click", ref: "e999" },
        ],
      },
      remembered,
      freshUrl: URL,
      freshSnapshot: SNAPSHOT_SHIFTED,
    });
    expect(missingOne).toBeNull();
  });

  it("scopes remembered snapshots per chat so another chat on the same tab cannot overwrite refs", () => {
    const snapA = [
      '- heading "Invoice 41" [ref=e1]',
      '- button "Archive" [ref=e20]',
      '- button "Delete" [ref=e21]',
    ].join("\n");
    const snapB = ['- heading "Invoice 41" [ref=e1]', '- button "Delete" [ref=e20]'].join("\n");
    rememberTabSnapshot({ sessionKey: CHAT_A, nodeId: NODE, targetId: "3", url: URL, snapshot: snapA });
    rememberTabSnapshot({ sessionKey: CHAT_B, nodeId: NODE, targetId: "3", url: URL, snapshot: snapB });

    const memA = getRememberedTabSnapshot({ sessionKey: CHAT_A, nodeId: NODE, targetId: "3" });
    const memB = getRememberedTabSnapshot({ sessionKey: CHAT_B, nodeId: NODE, targetId: "3" });
    expect(memA?.byRef.get("e20")?.label).toBe("Archive");
    expect(memB?.byRef.get("e20")?.label).toBe("Delete");

    // Chat A's click e20 (Archive) must fail closed when Archive is gone, never click Delete.
    expect(
      remapActRequestRefs({
        body: { kind: "click", ref: "e20" },
        remembered: memA,
        freshUrl: URL,
        freshSnapshot: snapB,
      }),
    ).toBeNull();
  });

  it("poisons a ref when a later snapshot on the same URL assigns it a different identity", () => {
    const snap1 = [
      '- heading "Invoice 41" [ref=e1]',
      '- button "Archive" [ref=e20]',
      '- button "Delete" [ref=e21]',
    ].join("\n");
    const snap2 = ['- heading "Invoice 41" [ref=e1]', '- button "Delete" [ref=e20]'].join("\n");
    rememberTabSnapshot({ sessionKey: CHAT_A, nodeId: NODE, targetId: "3", url: URL, snapshot: snap1 });
    rememberTabSnapshot({ sessionKey: CHAT_A, nodeId: NODE, targetId: "3", url: URL, snapshot: snap2 });

    const remembered = getRememberedTabSnapshot({ sessionKey: CHAT_A, nodeId: NODE, targetId: "3" });
    expect(remembered?.poisonedRefs.has("e20")).toBe(true);
    expect(
      remapActRequestRefs({
        body: { kind: "click", ref: "e20" },
        remembered,
        freshUrl: URL,
        freshSnapshot: ['- heading "Invoice 41" [ref=e1]', '- button "Delete" [ref=e30]'].join("\n"),
      }),
    ).toBeNull();

    // Navigating to a new URL resets poisoned refs.
    const nextUrl = "http://127.0.0.1:8174/tabs.html?tab=4";
    rememberTabSnapshot({ sessionKey: CHAT_A, nodeId: NODE, targetId: "3", url: nextUrl, snapshot: snap2 });
    const afterNav = getRememberedTabSnapshot({ sessionKey: CHAT_A, nodeId: NODE, targetId: "3" });
    expect(afterNav?.poisonedRefs.has("e20")).toBe(false);
    expect(
      remapActRequestRefs({
        body: { kind: "click", ref: "e20" },
        remembered: afterNav,
        freshUrl: nextUrl,
        freshSnapshot: ['- heading "Invoice 41" [ref=e1]', '- button "Delete" [ref=e30]'].join("\n"),
      }),
    ).toEqual({ kind: "click", ref: "e30" });
  });

  it("fails closed when the remembered snapshot had identical twins and one later disappeared", () => {
    const twoIdenticalRows = [
      '- list "Drafts":',
      "  - listitem:",
      '    - text "Untitled draft"',
      '    - button "Delete" [ref=e20]',
      "  - listitem:",
      '    - text "Untitled draft"',
      '    - button "Delete" [ref=e21]',
    ].join("\n");
    const oneRemainingRow = [
      '- list "Drafts":',
      "  - listitem:",
      '    - text "Untitled draft"',
      '    - button "Delete" [ref=e21]',
    ].join("\n");

    rememberTabSnapshot({ sessionKey: CHAT_A, nodeId: NODE, targetId: "3", url: URL, snapshot: twoIdenticalRows });
    const remembered = getRememberedTabSnapshot({ sessionKey: CHAT_A, nodeId: NODE, targetId: "3" });
    expect(remembered?.ambiguousRefs.has("e20")).toBe(true);
    expect(remembered?.ambiguousRefs.has("e21")).toBe(true);

    expect(
      remapActRequestRefs({
        body: { kind: "click", ref: "e20" },
        remembered,
        freshUrl: URL,
        freshSnapshot: oneRemainingRow,
      }),
    ).toBeNull();
  });

  it("fails closed when either the remembered or fresh snapshot was truncated", () => {
    rememberTabSnapshot({
      sessionKey: CHAT_A,
      nodeId: NODE,
      targetId: "3",
      url: URL,
      snapshot: SNAPSHOT_BEFORE,
      truncated: true,
    });
    expect(
      remapActRequestRefs({
        body: { kind: "click", ref: "e20" },
        remembered: getRememberedTabSnapshot({ sessionKey: CHAT_A, nodeId: NODE, targetId: "3" }),
        freshUrl: URL,
        freshSnapshot: SNAPSHOT_SHIFTED,
      }),
    ).toBeNull();

    rememberTabSnapshot({
      sessionKey: CHAT_A,
      nodeId: NODE,
      targetId: "3",
      url: URL,
      snapshot: SNAPSHOT_BEFORE,
      truncated: false,
    });
    expect(
      remapActRequestRefs({
        body: { kind: "click", ref: "e20" },
        remembered: getRememberedTabSnapshot({ sessionKey: CHAT_A, nodeId: NODE, targetId: "3" }),
        freshUrl: URL,
        freshSnapshot: SNAPSHOT_SHIFTED,
        freshTruncated: true,
      }),
    ).toBeNull();
  });

  it("fails closed when the URL changed, the element disappeared, or two identical elements exist", () => {
    rememberTabSnapshot({ sessionKey: CHAT_A, nodeId: NODE, targetId: "3", url: URL, snapshot: SNAPSHOT_BEFORE });
    const remembered = getRememberedTabSnapshot({ sessionKey: CHAT_A, nodeId: NODE, targetId: "3" });

    // Different URL.
    expect(
      remapActRequestRefs({
        body: { kind: "click", ref: "e20" },
        remembered,
        freshUrl: "http://127.0.0.1:8174/tabs.html?tab=4",
        freshSnapshot: SNAPSHOT_SHIFTED,
      }),
    ).toBeNull();

    // Label changed (e.g. Approve became Send to sales at the same ref number e20).
    expect(
      remapActRequestRefs({
        body: { kind: "click", ref: "e20" },
        remembered,
        freshUrl: URL,
        freshSnapshot: '- button "Send to sales" [ref=e20]',
      }),
    ).toBeNull();

    // Duplicate identical buttons (ambiguous identity).
    expect(
      remapActRequestRefs({
        body: { kind: "click", ref: "e20" },
        remembered,
        freshUrl: URL,
        freshSnapshot: ['- button "Approve" [ref=e20]', '- button "Approve" [ref=e21]'].join("\n"),
      }),
    ).toBeNull();

    // Cleared on stop across all chats for the node.
    rememberTabSnapshot({ sessionKey: CHAT_B, nodeId: NODE, targetId: "3", url: URL, snapshot: SNAPSHOT_BEFORE });
    clearRememberedTabSnapshots(NODE);
    expect(getRememberedTabSnapshot({ sessionKey: CHAT_A, nodeId: NODE, targetId: "3" })).toBeUndefined();
    expect(getRememberedTabSnapshot({ sessionKey: CHAT_B, nodeId: NODE, targetId: "3" })).toBeUndefined();
  });

  it("supersedes active refs on forgetTabSnapshot while keeping same-URL ref poisoning, and refuses empty sessionKey", () => {
    const snap1 = ['- heading "Invoice 41" [ref=e1]', '- button "Archive" [ref=e20]'].join("\n");
    const snap2 = ['- heading "Invoice 41" [ref=e1]', '- button "Delete" [ref=e20]'].join("\n");
    rememberTabSnapshot({ sessionKey: CHAT_A, nodeId: NODE, targetId: "3", url: URL, snapshot: snap1 });
    expect(getRememberedTabSnapshot({ sessionKey: CHAT_A, nodeId: NODE, targetId: "3" })).toBeDefined();

    // Unremembered snapshot supersedes active refs so stale acts from it cannot remap through snap1.
    forgetTabSnapshot({ sessionKey: CHAT_A, nodeId: NODE, targetId: "3" });
    expect(getRememberedTabSnapshot({ sessionKey: CHAT_A, nodeId: NODE, targetId: "3" })).toBeUndefined();

    // A later visible snapshot on the same URL still poisons e20 because seenByRef survived forgetTabSnapshot.
    rememberTabSnapshot({ sessionKey: CHAT_A, nodeId: NODE, targetId: "3", url: URL, snapshot: snap2 });
    const afterRevisit = getRememberedTabSnapshot({ sessionKey: CHAT_A, nodeId: NODE, targetId: "3" });
    expect(afterRevisit?.poisonedRefs.has("e20")).toBe(true);
    expect(
      remapActRequestRefs({
        body: { kind: "click", ref: "e20" },
        remembered: afterRevisit,
        freshUrl: URL,
        freshSnapshot: ['- heading "Invoice 41" [ref=e1]', '- button "Delete" [ref=e30]'].join("\n"),
      }),
    ).toBeNull();

    // Missing or blank sessionKey is never remembered or remapped.
    rememberTabSnapshot({ sessionKey: "", nodeId: NODE, targetId: "3", url: URL, snapshot: snap1 });
    rememberTabSnapshot({ nodeId: NODE, targetId: "3", url: URL, snapshot: snap1 });
    expect(getRememberedTabSnapshot({ sessionKey: "", nodeId: NODE, targetId: "3" })).toBeUndefined();
    expect(getRememberedTabSnapshot({ nodeId: NODE, targetId: "3" })).toBeUndefined();
  });
});
