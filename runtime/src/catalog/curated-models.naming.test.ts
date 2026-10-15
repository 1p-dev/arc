import { describe, expect, it } from "vitest";
import { fixtureCatalogue, fixtureModel, useFixtureCatalogue } from "../../test/helpers/models.js";
import { buildPublishedCatalogue } from "./catalogue-format.js";
import { buildCatalogueSnapshot, currentCatalogue, replaceCatalogue } from "./catalogue-holder.js";
import {
  curatedAliasFor,
  curatedAliasRef,
  curatedBareModelCandidates,
  curatedCanonicalModelId,
  curatedContextWindow,
  curatedDefaultFor,
  curatedDefaultsFor,
  curatedDispatchModelId,
  curatedSuccessor,
  effortSpecForModel,
  isCuratedHarnessName,
  isCuratedModel,
  isCurrentRowOrDatedSnapshot,
  resolveCuratedHarnessName,
} from "./curated-models.js";

// The readers of the naming fields (otherIds, alias, defaultFor, harnessNames),
// on the fixture catalogue. The fixture's player-one-fixture-l3 provider carries one
// row with every field and one whose harness names differ by harness.

useFixtureCatalogue();

const named = () => fixtureModel("named-flagship");
const small = () => fixtureModel("named-small");
const otherIdsOf = () => named().row.otherIds ?? [];

/** The fixture's superseded keys that point at the named row: a dropped id and its old spelling. */
function supersededSpellings(): string[] {
  const entry = fixtureCatalogue().providers.find((provider) => provider.id === named().provider);
  return Object.entries(entry?.superseded ?? {})
    .filter(([, successor]) => successor === named().id)
    .map(([key]) => key);
}

describe("curatedCanonicalModelId", () => {
  it("answers a row's own id, and each other id in any case, as the row id", () => {
    const { provider, id } = named();
    expect(otherIdsOf().length).toBeGreaterThan(0);
    expect(curatedCanonicalModelId(provider, id)).toBe(id);
    for (const otherId of otherIdsOf()) {
      expect(curatedCanonicalModelId(provider, otherId)).toBe(id);
      expect(curatedCanonicalModelId(provider, otherId.toUpperCase())).toBe(id);
    }
    expect(curatedCanonicalModelId(provider, id.toUpperCase())).toBe(id);
  });

  it("leaves a superseded key, an unknown id and another provider's id unchanged", () => {
    const { provider, id } = named();
    expect(supersededSpellings().length).toBe(2);
    for (const key of supersededSpellings()) {
      expect(curatedCanonicalModelId(provider, key)).toBe(key);
      expect(curatedSuccessor(provider, key)).toBe(id);
    }
    expect(curatedCanonicalModelId(provider, "player-one-no-such-model")).toBe("player-one-no-such-model");
    const other = fixtureModel("api-flagship");
    expect(curatedCanonicalModelId(other.provider, otherIdsOf()[0] ?? "")).toBe(otherIdsOf()[0]);
    expect(curatedCanonicalModelId("player-one-uncurated", id)).toBe(id);
  });

  it("makes every per-model lookup answer an other id as its row", () => {
    const { provider, id } = named();
    for (const otherId of otherIdsOf()) {
      expect(isCuratedModel(provider, otherId)).toBe(true);
      expect(isCurrentRowOrDatedSnapshot(provider, otherId)).toBe(true);
      expect(isCurrentRowOrDatedSnapshot(provider, `${otherId}-20260201`)).toBe(true);
      expect(curatedSuccessor(provider, otherId)).toBeUndefined();
      expect(curatedContextWindow(provider, otherId)).toBe(curatedContextWindow(provider, id));
      expect(effortSpecForModel({ provider, id: otherId })).toEqual(effortSpecForModel({ provider, id }));
    }
  });
});

describe("curatedDispatchModelId", () => {
  it("sends a row as itself, a spelling as its row, and a superseded id or its dated snapshot as the successor", () => {
    const { provider, id } = named();
    expect(curatedDispatchModelId(provider, id)).toBe(id);
    expect(curatedDispatchModelId(provider, otherIdsOf()[0] ?? "")).toBe(id);
    for (const key of supersededSpellings()) {
      expect(curatedDispatchModelId(provider, key)).toBe(id);
      expect(curatedDispatchModelId(provider, `${key}-20260201`)).toBe(id);
    }
    expect(curatedDispatchModelId(provider, "player-one-no-such-model")).toBe("player-one-no-such-model");
    expect(curatedDispatchModelId("player-one-uncurated", id)).toBe(id);
  });
});

describe("aliases", () => {
  it("names one row, ignoring case, and is read back from the row by id or other id", () => {
    const { provider, id, row } = named();
    const alias = row.alias ?? "";
    expect(alias).not.toBe("");
    expect(curatedAliasRef(alias)).toEqual({ provider, id });
    expect(curatedAliasRef(` ${alias.toUpperCase()} `)).toEqual({ provider, id });
    expect(curatedAliasFor(provider, id)).toBe(alias);
    expect(curatedAliasFor(provider, otherIdsOf()[0] ?? "")).toBe(alias);
  });

  it("answers nothing for a name no row carries", () => {
    expect(curatedAliasRef("player-one-no-such-alias")).toBeUndefined();
    expect(curatedAliasRef("")).toBeUndefined();
    expect(curatedAliasFor(small().provider, small().id)).toBeUndefined();
  });
});

describe("defaultFor", () => {
  it("finds a provider's default for a purpose, and lists every provider's in catalogue order", () => {
    const { provider, id } = named();
    expect(curatedDefaultFor(provider, "image-description")).toBe(id);
    expect(curatedDefaultFor(fixtureModel("api-flagship").provider, "image-description")).toBeUndefined();
    const expected = fixtureCatalogue().providers.flatMap((entry) => {
      const row = entry.models.find((candidate) => candidate.defaultFor?.includes("image-description"));
      return row ? [{ provider: entry.id, id: row.id }] : [];
    });
    expect(expected.length).toBeGreaterThan(0);
    expect(curatedDefaultsFor("image-description")).toEqual(expected);
  });

  it("keeps each purpose's default apart: a provider's web-search default is its own row", () => {
    expect(curatedDefaultFor(small().provider, "web-search")).toBe(small().id);
    expect(curatedDefaultFor(small().provider, "image-description")).toBe(named().id);
    expect(curatedDefaultFor(fixtureModel("api-flagship").provider, "web-search")).toBeUndefined();
  });
});

describe("harness names", () => {
  it("resolves a row, an other id and a dated snapshot to the row's name for each harness", () => {
    const { provider, id, row } = named();
    for (const harness of ["claude", "claude-cli"] as const) {
      const name = row.harnessNames?.[harness];
      expect(name).toBeDefined();
      for (const ref of [`${provider}/${id}`, id, otherIdsOf()[0] ?? "", `${id}-20260201`]) {
        expect(resolveCuratedHarnessName(harness, ref), `${harness} ${ref}`).toEqual({
          provider,
          id,
          name,
          superseded: false,
        });
      }
    }
  });

  it("resolves a superseded id, and its old spelling, to its successor's name, marked superseded", () => {
    const { provider, id, row } = named();
    for (const key of supersededSpellings()) {
      expect(resolveCuratedHarnessName("claude-cli", key)).toEqual({
        provider,
        id,
        name: row.harnessNames?.["claude-cli"],
        superseded: true,
      });
    }
  });

  it("keeps the two harnesses' vocabularies apart", () => {
    const names = small().row.harnessNames ?? {};
    expect(names.claude).not.toBe(names["claude-cli"]);
    expect(isCuratedHarnessName("claude", names.claude ?? "")).toBe(true);
    expect(isCuratedHarnessName("claude-cli", names.claude ?? "")).toBe(false);
    expect(isCuratedHarnessName("claude-cli", (names["claude-cli"] ?? "").toUpperCase())).toBe(true);
    expect(resolveCuratedHarnessName("claude", small().id)?.name).toBe(names.claude);
    expect(resolveCuratedHarnessName("claude-cli", small().id)?.name).toBe(names["claude-cli"]);
  });

  it("answers a row with no harness name without one, and nothing for an unknown id", () => {
    const plain = fixtureModel("api-flagship");
    expect(resolveCuratedHarnessName("claude", plain.ref)).toEqual({
      provider: plain.provider,
      id: plain.id,
      superseded: false,
    });
    // A bare id is looked up only on providers whose rows carry names for the harness.
    expect(resolveCuratedHarnessName("claude", plain.id)).toBeUndefined();
    expect(resolveCuratedHarnessName("claude", "player-one-no-such-model")).toBeUndefined();
    expect(resolveCuratedHarnessName("claude", "")).toBeUndefined();
  });
});

describe("curatedBareModelCandidates", () => {
  it("reads an alias, a row id, an other id and a superseded key, each on its one provider", () => {
    const { provider, id, row } = named();
    expect(curatedBareModelCandidates(row.alias ?? "")).toEqual([{ provider, id }]);
    expect(curatedBareModelCandidates(id)).toEqual([{ provider, id }]);
    expect(curatedBareModelCandidates(otherIdsOf()[0] ?? "")).toEqual([{ provider, id }]);
    const [key] = supersededSpellings();
    expect(curatedBareModelCandidates(key ?? "")).toEqual([{ provider, id: key }]);
    expect(curatedBareModelCandidates("player-one-no-such-model")).toEqual([]);
    expect(curatedBareModelCandidates(`${provider}/${id}`)).toEqual([]);
  });

  it("lists every provider an ambiguous bare id could mean, in catalogue order", () => {
    // Two providers serving one id, as openai and openai-codex do.
    const row = (recommended: boolean) => ({
      ...named().row,
      provider: undefined,
      otherIds: undefined,
      alias: undefined,
      defaultFor: undefined,
      harnessNames: undefined,
      recommended,
    });
    const file = (provider: string) => ({
      provider,
      models: [row(true)],
      superseded: {},
      removed: [],
      disabled: [],
    });
    const index = {
      schemaVersion: 1,
      revision: 1,
      news: null,
      providers: ["player-one-shared-a", "player-one-shared-b"],
    };
    const published = buildPublishedCatalogue(
      index,
      new Map<string, unknown>(
        index.providers.map((provider) => [provider, JSON.parse(JSON.stringify(file(provider)))]),
      ),
    );
    const snapshot = buildCatalogueSnapshot({
      index: published.index,
      indexBytes: published.indexBytes,
      files: new Map(published.providers.map((entry) => [entry.id, entry.bytes])),
      origin: "bundled",
    });
    if (!snapshot.ok) {
      throw new Error(snapshot.errors.join("\n"));
    }
    const previous = currentCatalogue();
    replaceCatalogue(snapshot.value);
    try {
      expect(curatedBareModelCandidates(named().id)).toEqual([
        { provider: "player-one-shared-a", id: named().id },
        { provider: "player-one-shared-b", id: named().id },
      ]);
    } finally {
      replaceCatalogue(previous);
    }
  });
});
