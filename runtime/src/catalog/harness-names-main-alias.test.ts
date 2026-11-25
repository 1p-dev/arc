import { describe, expect, it } from "vitest";
import { HARNESSES } from "../canon/harnesses/index.js";
import { CURATED } from "./curated-models.js";

/**
 * A harness's name for its own main slot (`endpoint.slots.mainAlias`, Claude Code's `default`) means whatever model the
 * session runs, so no catalogue row may carry it as its own name in that harness's vocabularies: Sonnet 5.5's `default`
 * read two Opus sessions on mai as Sonnet for 37 minutes (A-1125-17, 25 Nov 2026).
 */
describe("a harness's name for its own main slot", () => {
  const rows = Object.values(CURATED).flat();
  const cases = Object.values(HARNESSES).flatMap((definition) => {
    const alias = definition.endpoint?.slots?.mainAlias;
    if (!alias) {
      return [];
    }
    const keys = [
      ...(definition.models.control.kind === "catalogue-name" ? [definition.models.control.key] : []),
      ...(definition.endpoint?.models.kind === "catalogue-names" ? [definition.endpoint.models.key] : []),
    ];
    return [{ harness: definition.id, alias, keys }];
  });

  it("is declared for Claude Code", () => {
    expect(cases.map((entry) => entry.harness)).toContain("claude");
    expect(rows.length).toBeGreaterThan(0);
  });

  it.each(cases)("is no catalogue row's name for $harness", ({ alias, keys }) => {
    const named = rows.filter((row) => keys.some((key) => row.harnessNames?.[key as never] === alias));
    expect(named.map((row) => row.id)).toEqual([]);
  });
});
