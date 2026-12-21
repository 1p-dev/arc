import { afterEach, describe, expect, it } from "vitest";
import {
  clearRememberedTabSnapshots,
  getRememberedTabSnapshot,
  remapActRequestRefs,
  rememberTabSnapshot,
  resetRememberedTabSnapshotsForTests,
} from "./browser-tool.ref-memory.js";

const NODE = "sidekick-chrome-1";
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
    rememberTabSnapshot({ nodeId: NODE, targetId: "3", url: URL, snapshot: SNAPSHOT_BEFORE });
    const remembered = getRememberedTabSnapshot(NODE, "3");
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
    rememberTabSnapshot({ nodeId: NODE, targetId: "3", url: URL, snapshot: SNAPSHOT_BEFORE });
    const remembered = getRememberedTabSnapshot(NODE, "3");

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

  it("fails closed when the URL changed, the element disappeared, or two identical elements exist", () => {
    rememberTabSnapshot({ nodeId: NODE, targetId: "3", url: URL, snapshot: SNAPSHOT_BEFORE });
    const remembered = getRememberedTabSnapshot(NODE, "3");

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

    // Cleared on stop.
    clearRememberedTabSnapshots(NODE);
    expect(getRememberedTabSnapshot(NODE, "3")).toBeUndefined();
  });
});
