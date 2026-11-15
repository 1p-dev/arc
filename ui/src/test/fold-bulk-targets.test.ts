import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { foldHealthIsPaused, foldItemCanWrite } from "@/components/fold/FoldRuntimeUi";
import type { FoldRuntimeHealth, FoldRuntimeItem } from "@/gateway/foldApi";

/**
 * Pause all and Resume all must count and target what they can actually
 * change. Both used to take every writable index, so a page with nothing
 * paused still offered "Resume all 44" and, pressed, sent a resume for
 * forty-four indexes that were already running.
 */
function item(id: string, patch: Partial<FoldRuntimeItem> = {}): FoldRuntimeItem {
  return { runtime_id: id, ...patch } as FoldRuntimeItem;
}

function health(status: string): FoldRuntimeHealth {
  return { status } as FoldRuntimeHealth;
}

// Mirrors the page's derivation, so the rule is asserted rather than the wiring.
function bulkTargets(
  items: FoldRuntimeItem[],
  healthById: Map<string, FoldRuntimeHealth>,
) {
  const writable = items.filter(foldItemCanWrite);
  return {
    pausable: writable.filter((i) => !foldHealthIsPaused(healthById.get(i.runtime_id))),
    resumable: writable.filter((i) => foldHealthIsPaused(healthById.get(i.runtime_id))),
  };
}

describe("Fold bulk targets", () => {
  const items = [
    item("running-1"),
    item("running-2"),
    item("paused-1"),
    item("read-only", { can_write: false }),
    item("unavailable", { available: false }),
  ];
  const healthById = new Map([
    ["running-1", health("indexing")],
    ["running-2", health("idle")],
    ["paused-1", health("indexing_paused")],
    ["read-only", health("indexing_paused")],
  ]);

  it("splits writable indexes by whether they are paused", () => {
    const { pausable, resumable } = bulkTargets(items, healthById);
    expect(pausable.map((i) => i.runtime_id)).toEqual(["running-1", "running-2"]);
    expect(resumable.map((i) => i.runtime_id)).toEqual(["paused-1"]);
  });

  it("never offers to resume when nothing is paused", () => {
    const noneePaused = new Map([
      ["running-1", health("indexing")],
      ["running-2", health("idle")],
      ["paused-1", health("idle")],
    ]);
    expect(bulkTargets(items, noneePaused).resumable).toEqual([]);
  });

  it("never offers to pause when everything already is", () => {
    const allPaused = new Map(
      items.map((i) => [i.runtime_id, health("indexing_paused")] as const),
    );
    expect(bulkTargets(items, allPaused).pausable).toEqual([]);
  });

  // An index we cannot write to belongs in neither set, whatever its state.
  it("leaves read-only and unavailable indexes out of both", () => {
    const { pausable, resumable } = bulkTargets(items, healthById);
    for (const set of [pausable, resumable]) {
      expect(set.map((i) => i.runtime_id)).not.toContain("read-only");
      expect(set.map((i) => i.runtime_id)).not.toContain("unavailable");
    }
  });

  it("treats a paused pause-phase as paused, not just the status", () => {
    expect(foldHealthIsPaused({ pause: { phase: "paused" } } as FoldRuntimeHealth)).toBe(true);
    expect(foldHealthIsPaused({ status: "indexing" } as FoldRuntimeHealth)).toBe(false);
    expect(foldHealthIsPaused(undefined)).toBe(false);
  });
});

describe("Fold bulk buttons", () => {
  it("count and gate on their own target set, not the writable one", () => {
    const src = readFileSync("src/pages/Fold.tsx", "utf8");
    expect(src).toContain("const pausableItems");
    expect(src).toContain("const resumableItems");
    // The writable set alone must not drive a bulk action again.
    expect(src).not.toMatch(/Pause all \{writableItems\.length\}/);
    expect(src).not.toMatch(/Resume all \{writableItems\.length\}/);
    expect(src).toMatch(/isBulk \? pausableItems\.map/);
    expect(src).toMatch(/isBulk \? resumableItems\.map/);
    // The buttons live in the Status section (2026-11-15) and take only these counts.
    expect(src).toMatch(/pausableCount=\{pausableItems\.length\}/);
    expect(src).toMatch(/resumableCount=\{resumableItems\.length\}/);
    const section = readFileSync("src/pages/fold/FoldStatusSection.tsx", "utf8");
    expect(section).not.toMatch(/writable/i);
    expect(section).toMatch(/disabled=\{bulkBusy \|\| pausableCount === 0\}/);
    expect(section).toMatch(/resumableCount > 0 \?/);
  });
});
