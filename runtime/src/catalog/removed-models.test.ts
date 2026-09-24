import { describe, expect, it } from "vitest";
import { fixtureModel, fixtureRemoved, useFixtureCatalogue } from "../../test/helpers/models.js";
import { CURATED, listSupersededModels } from "./curated-models.js";
import { REMOVED_MODEL_PATTERNS, isRemovedModel } from "./removed-models.js";

/**
 * The withdrawn-model list ("remove list"): each provider file's `removed`
 * entries. The rules they carry, written in removed-models.ts's header as
 * instructions to whoever adds the next one, are what these cases hold:
 *
 *  - a withdrawn model is DROPPED, never replaced -- the scanner's job, pinned
 *    in model-routing-check.test.ts; here we pin only which refs are withdrawn;
 *  - an entry is anchored at both ends, so a pattern for a base id does not
 *    also take an unrelated suffixed variant;
 *  - an entry matches its own provider's refs only (the Ollama Cloud ids are
 *    still valid on a local Ollama server), unless it says `anyProvider`, when
 *    it also matches the bare id and the id on any provider.
 *
 * Withdrawal is distinct from curated-list staleness: a superseded id is
 * repointed, not dropped, so no removed pattern may take one.
 */

describe("isRemovedModel", () => {
  useFixtureCatalogue();

  it("names a withdrawn id on its provider, in any case and with surrounding space", () => {
    const removed = fixtureRemoved();
    expect(isRemovedModel(removed.ref)).toBe(true);
    expect(isRemovedModel(removed.ref.toUpperCase())).toBe(true);
    expect(isRemovedModel(`  ${removed.ref}  `)).toBe(true);
  });

  it("does not take a suffixed variant, another provider, or the bare id of a provider-scoped entry", () => {
    const removed = fixtureRemoved();
    expect(isRemovedModel(`${removed.ref}-mini`)).toBe(false);
    expect(isRemovedModel(`${fixtureModel("plan-default").provider}/${removed.id}`)).toBe(false);
    expect(isRemovedModel(`ollama/${removed.id}`)).toBe(false);
    expect(isRemovedModel(removed.id)).toBe(false);
  });

  it("takes the bare id and any provider when the entry says anyProvider", () => {
    const everywhere = `${fixtureRemoved().id}-everywhere`;
    expect(isRemovedModel(`${fixtureRemoved().provider}/${everywhere}`)).toBe(true);
    expect(isRemovedModel(everywhere)).toBe(true);
    expect(isRemovedModel(`another-provider/${everywhere}`)).toBe(true);
    expect(isRemovedModel(`${everywhere}-spark`)).toBe(false);
  });

  it("does not name a current model, or an empty ref, as withdrawn", () => {
    expect(isRemovedModel(fixtureModel("api-flagship").ref)).toBe(false);
    expect(isRemovedModel("")).toBe(false);
  });
});

describe("the shipped remove list", () => {
  it("anchors every pattern at the end", () => {
    // Without `$` a base-id pattern also takes every suffixed variant, which
    // would drop pins that should be repointed.
    for (const pattern of REMOVED_MODEL_PATTERNS) {
      expect(pattern.source, `unanchored pattern: ${pattern}`).toMatch(/\$$/);
    }
  });

  it("is case-insensitive throughout", () => {
    for (const pattern of REMOVED_MODEL_PATTERNS) {
      expect(pattern.flags, `pattern missing /i: ${pattern}`).toContain("i");
    }
  });

  it("carries no global flag, which would make matching stateful across calls", () => {
    // `RegExp.prototype.test` with /g advances lastIndex, so the same ref would
    // alternate true/false across calls. `some(re => re.test(ref))` is called
    // once per config slot on every boot, so this would be a live defect.
    for (const pattern of REMOVED_MODEL_PATTERNS) {
      expect(pattern.flags, `pattern has /g: ${pattern}`).not.toContain("g");
    }
  });

  it("never takes a current row or a superseded id", () => {
    for (const row of Object.values(CURATED).flat()) {
      expect(isRemovedModel(`${row.provider}/${row.id}`), `${row.provider}/${row.id}`).toBe(false);
    }
    for (const { provider, id } of listSupersededModels()) {
      expect(isRemovedModel(`${provider}/${id}`), `superseded ${provider}/${id}`).toBe(false);
    }
  });
});
