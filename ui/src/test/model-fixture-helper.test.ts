import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  FIXTURE_CATALOGUE_DIR,
  fixtureModel,
  fixtureModels,
  fixtureProviders,
  fixtureRef,
  parseJsonc,
} from "@/test/helpers/models";

/**
 * The UI reads the runtime's fixture catalogue rather than keeping its own, so
 * a change to those files that the UI read cannot follow must fail here, not
 * as a puzzling miss in some picker test.
 */
describe("the UI's model fixture reads the runtime fixture catalogue", () => {
  it("finds the fixture directory from its own location", () => {
    expect(existsSync(join(FIXTURE_CATALOGUE_DIR, "index.jsonc"))).toBe(true);
  });

  it("loads every provider file in the directory, index-listed ones first", () => {
    const files = readdirSync(FIXTURE_CATALOGUE_DIR)
      .filter((name) => name.endsWith(".jsonc") && name !== "index.jsonc")
      .map((name) => name.slice(0, -".jsonc".length));
    const providers = fixtureProviders();
    expect([...providers].sort()).toEqual([...files].sort());
    const index = parseJsonc(readFileSync(join(FIXTURE_CATALOGUE_DIR, "index.jsonc"), "utf8")) as {
      providers: string[];
    };
    expect(providers.slice(0, index.providers.length)).toEqual(index.providers);
  });

  it("shapes every row as a models.list entry with its provider, id and name", () => {
    // A provider may have no chat rows at all: a voice or embedding provider
    // holds its models in kind blocks, which models.list never sends.
    expect(fixtureProviders().filter((provider) => fixtureModels(provider).length > 0).length).toBeGreaterThan(1);
    for (const provider of fixtureProviders()) {
      const rows = fixtureModels(provider);
      for (const row of rows) {
        expect(row.provider).toBe(provider);
        expect(typeof row.id).toBe("string");
        expect(typeof row.name).toBe("string");
      }
    }
  });

  it("names a model by id or provider/id, and says what exists when it is missing", () => {
    const flagship = fixtureModel("api-flagship");
    expect(flagship.recommended).toBe(true);
    expect(fixtureModel(fixtureRef("api-flagship"))).toEqual(flagship);
    expect(() => fixtureModel("no-such-model")).toThrow(/has no model named no-such-model; it has .*api-flagship/);
  });

  it("hands out copies, so one test's edit never reaches another", () => {
    fixtureModel("api-flagship").name = "changed";
    expect(fixtureModel("api-flagship").name).not.toBe("changed");
  });

  it("parses JSONC: comments and trailing commas outside strings, string contents kept", () => {
    expect(
      parseJsonc(`{
        // a line comment
        "url": "https://example.test/a,b", /* a block comment */
        "list": [1, 2,],
      }`),
    ).toEqual({ url: "https://example.test/a,b", list: [1, 2] });
  });
});
