/**
 * The unindexed-reason vocabulary, and the UI's copy of it.
 *
 * The vocabulary is Fold's and the runtime owns the list
 * (`FOLD_UNINDEXED_REASONS` in `runtime/src/knowledge/fold-client.ts`). The UI
 * cannot import runtime source, so `ui/src/gateway/foldApi.ts` keeps labels for
 * the same keys -- the "UI copy across the wire" case the root AGENTS.md names,
 * whose remedy is a parity test beside the owner. Without this, adding a reason
 * to the runtime would render in the UI as `embedding failed` forever and
 * nobody would notice, because an unlabelled reason still displays.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  FOLD_UNINDEXED_REASONS,
  isKnownFoldUnindexedReason,
} from "../../runtime/src/knowledge/fold-client.js";
import { FOLD_BENIGN_UNINDEXED_REASONS } from "../../runtime/src/knowledge/fold-unindexed.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function uiSkipReasonKeys(): string[] {
  const source = fs.readFileSync(path.join(repoRoot, "ui/src/gateway/foldApi.ts"), "utf8");
  const start = source.indexOf("export const FOLD_SKIP_REASON_LABELS: Record<string, string> = {");
  expect(start, "FOLD_SKIP_REASON_LABELS not found in the UI fold API").toBeGreaterThan(-1);
  const end = source.indexOf("};", start);
  return [...source.slice(start, end).matchAll(/^\s{2}([a-z_]+):/gmu)].map((match) => match[1]);
}

describe("unindexed reasons", () => {
  it("gives every reason the runtime knows a label in the UI", () => {
    const labelled = new Set(uiSkipReasonKeys());
    for (const reason of FOLD_UNINDEXED_REASONS) {
      expect(labelled.has(reason), `the UI has no label for "${reason}"`).toBe(true);
    }
  });

  it("labels nothing the runtime does not know, so a stale key cannot linger", () => {
    for (const reason of uiSkipReasonKeys()) {
      expect(isKnownFoldUnindexedReason(reason), `"${reason}" is labelled in the UI but unknown to the runtime`).toBe(
        true,
      );
    }
  });

  it("classifies every benign reason as one Fold actually reports", () => {
    for (const reason of FOLD_BENIGN_UNINDEXED_REASONS) {
      expect(isKnownFoldUnindexedReason(reason)).toBe(true);
    }
  });

  it("keeps the reasons the 2026-09-11 investigation found silently missing", () => {
    // file_too_large is the 18 oversize JSON exports; summary_failed is the two
    // files that failed on 09-09 and stayed unindexed while health read healthy.
    expect(FOLD_UNINDEXED_REASONS).toContain("file_too_large");
    expect(FOLD_UNINDEXED_REASONS).toContain("summary_failed");
  });

  it("treats Fold's unreadable skip reason as known, benign, and labelled in the UI", () => {
    expect(FOLD_UNINDEXED_REASONS).toContain("unreadable");
    expect(FOLD_BENIGN_UNINDEXED_REASONS).toContain("unreadable");
    expect(uiSkipReasonKeys()).toContain("unreadable");
  });
});
