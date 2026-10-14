import { describe, expect, it } from "vitest";
import {
  getModelFitStatus,
  getRecommendation,
  sortModels,
} from "@/components/ModelPickerModal";
import { compareModelsByRelease, compareOllamaModels } from "@/components/modelProviders";
import { fixtureModel, fixtureModels } from "@/test/helpers/models";

// Which model is newer, and which is the provider's default, are catalogue
// facts that arrive over the wire (`releasedAt`, `recommended`). The pickers
// read them and nothing else: no tier table of model families, no version
// parsed out of an id. Both had drifted before, leaving a new flagship below
// its predecessor and the badge on a model that was no longer the default.

describe("ModelPickerModal ordering", () => {
  it("sorts a family newest release first", () => {
    const rows = fixtureModels("player-one-fixture-api");
    const sorted = sortModels(rows);
    const dates = sorted.map((m) => m.releasedAt ?? "");
    expect(dates).toEqual([...dates].sort().reverse());
    expect(sorted[0].id).toBe(fixtureModel("api-thinker").id);
    expect(sorted.at(-1)?.id).toBe(fixtureModel("api-mini").id);
  });

  it("keeps the gateway's order for rows released the same day", () => {
    const rows = fixtureModels("player-one-fixture-api");
    const flagship = fixtureModel("api-flagship");
    const twins = rows.filter((m) => m.releasedAt === flagship.releasedAt);
    expect(twins.length).toBeGreaterThan(1);
    const sortedTwins = sortModels(rows).filter((m) => m.releasedAt === flagship.releasedAt);
    expect(sortedTwins.map((m) => m.id)).toEqual(twins.map((m) => m.id));
    expect(sortModels([...twins].reverse()).map((m) => m.id)).toEqual([...twins].reverse().map((m) => m.id));
  });

  it("puts an undated row after every dated one, whatever its id or name says", () => {
    const undated = { ...fixtureModel("api-mini"), name: "Pro Ultra Max", releasedAt: undefined };
    const rows = [undated, fixtureModel("api-flagship"), fixtureModel("api-thinker")];
    expect(sortModels(rows).at(-1)).toBe(undated);
  });

  it("orders exactly as the chat popover's comparator does", () => {
    const rows = fixtureModels();
    expect(sortModels(rows).map((m) => `${m.provider}/${m.id}`)).toEqual(
      [...rows].sort(compareModelsByRelease).map((m) => `${m.provider}/${m.id}`),
    );
  });
});

describe("the Ollama family's order", () => {
  it("leads with the largest context window, then the newest release", () => {
    const small = { ...fixtureModel("api-thinker"), contextWindow: 64_000 };
    const bigOld = { ...fixtureModel("api-mini"), contextWindow: 256_000 };
    const bigNew = { ...fixtureModel("api-flagship"), contextWindow: 256_000 };
    const sorted = [small, bigOld, bigNew].sort(compareOllamaModels);
    expect(sorted).toEqual([bigNew, bigOld, small]);
  });
});

describe("getRecommendation", () => {
  it("badges the row the catalogue marks recommended, whatever its id", () => {
    const recommended = fixtureModels("player-one-fixture-api").filter((m) => m.recommended === true);
    expect(recommended).toHaveLength(1);
    expect(getRecommendation(recommended[0])?.label).toBe("Recommended");
    expect(getRecommendation(recommended[0])?.tooltip).toContain("recommended default");
  });

  it("does not badge a row the catalogue does not mark", () => {
    expect(getRecommendation(fixtureModel("api-mini"))).toBeNull();
  });
});

describe("getModelFitStatus", () => {
  it("allows a high-occupancy equal-window move", () => {
    expect(getModelFitStatus({ contextWindow: 200_000 }, 195_000, 200_000)).toBe("fits");
  });

  it("allows a high-occupancy move to a larger window", () => {
    expect(getModelFitStatus({ contextWindow: 250_000 }, 195_000, 200_000)).toBe("fits");
  });

  it("allows an equal-or-larger move when the thread exceeds both windows", () => {
    // Mirrors the runtime guard: never strand an over-window thread on the
    // model it is trying to leave (2026-08-03 deadlock).
    expect(getModelFitStatus({ contextWindow: 200_000 }, 219_000, 200_000)).toBe("fits");
    expect(getModelFitStatus({ contextWindow: 1_000_000 }, 219_000, 200_000)).toBe("fits");
  });

  it("uses the 5% cushion only when downsizing", () => {
    expect(getModelFitStatus({ contextWindow: 200_000 }, 190_000, 250_000)).toBe("fits");
    expect(getModelFitStatus({ contextWindow: 200_000 }, 191_000, 250_000)).toBe("too-small");
  });

  it("keeps unknown destination windows lenient", () => {
    expect(getModelFitStatus({}, 191_000, 250_000)).toBe("unknown");
  });
});
