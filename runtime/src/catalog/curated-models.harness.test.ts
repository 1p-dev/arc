import { describe, expect, it } from "vitest";
import { fixtureCatalogue, fixtureModel, useFixtureCatalogue } from "../../test/helpers/models.js";
import { harnessModelIdFor } from "./curated-models.js";

describe("harnessModelIdFor", () => {
  it("codex: returns the bare model id advertised by the adapter", () => {
    expect(harnessModelIdFor("codex", "some-provider/some-model")).toBe("some-model");
    expect(harnessModelIdFor("codex", "some-model")).toBe("some-model");
  });

  it("codex: strips legacy effort suffixes because effort is a separate config option", () => {
    expect(harnessModelIdFor("codex", "some-provider/some-model[medium]")).toBe("some-model");
    expect(harnessModelIdFor("codex", "some-model[high]")).toBe("some-model");
  });

  it("unknown/future harness: passes the bare catalogue id through (best-effort)", () => {
    expect(harnessModelIdFor("kimi", "some-provider/some-model")).toBe("some-model");
    expect(harnessModelIdFor("gemini", "another-provider/another-model")).toBe("another-model");
  });

  describe("claude: the adapter's names are catalogue data (harnessNames)", () => {
    // On the fixture: player-one-fixture-l3's rows carry claude harness names, and two
    // superseded keys (a dropped id and its old spelling) point at one of them.
    useFixtureCatalogue();
    const named = () => fixtureModel("named-flagship");
    const claudeName = (name: string) => fixtureModel(name).row.harnessNames?.claude ?? "";

    it("maps a row, its other id and a dated snapshot of it to the row's name", () => {
      const { ref, id, row } = named();
      for (const input of [ref, id, row.otherIds?.[0] ?? "", `${ref}-20260201`]) {
        expect(harnessModelIdFor("claude", input), input).toBe(claudeName("named-flagship"));
      }
      expect(harnessModelIdFor("claude", fixtureModel("named-small").ref)).toBe(claudeName("named-small"));
    });

    it("maps a superseded id, and its old spelling, to its successor's name", () => {
      const keys = Object.entries(
        fixtureCatalogue().providers.find((entry) => entry.id === named().provider)?.superseded ?? {},
      )
        .filter(([, successor]) => successor === named().id)
        .map(([key]) => key);
      expect(keys.length).toBe(2);
      for (const key of keys) {
        expect(harnessModelIdFor("claude", `${named().provider}/${key}`)).toBe(claudeName("named-flagship"));
        expect(harnessModelIdFor("claude", key)).toBe(claudeName("named-flagship"));
      }
    });

    it("passes one of the adapter's own names through (idempotent)", () => {
      const name = claudeName("named-small");
      expect(harnessModelIdFor("claude", name)).toBe(name);
      expect(harnessModelIdFor("claude", harnessModelIdFor("claude", named().ref))).toBe(claudeName("named-flagship"));
    });

    it("passes a row with no name, or an id the catalogue cannot resolve, through bare", () => {
      const plain = fixtureModel("api-flagship");
      expect(harnessModelIdFor("claude", plain.ref)).toBe(plain.id);
      expect(harnessModelIdFor("claude", "some-provider/player-one-unresolvable-model")).toBe(
        "player-one-unresolvable-model",
      );
    });
  });
});
