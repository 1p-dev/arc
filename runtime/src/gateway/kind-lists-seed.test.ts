import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeRoutingStore,
  readKindLists,
  setRoutingDbPathForTests,
  writeKindLists,
} from "../agents/routing/store.js";
import { fixtureModel, installFixtureCatalogue } from "../../test/helpers/models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { seedKindListsFromConfig } from "./kind-lists-seed.js";

const cfg = (picks: { judgementModel?: string; searchProvider?: string }): PlayerOneConfig =>
  ({
    agents: { defaults: { ...(picks.judgementModel ? { judgementModel: picks.judgementModel } : {}) } },
    tools: { web: { search: { ...(picks.searchProvider ? { provider: picks.searchProvider } : {}) } } },
  }) as unknown as PlayerOneConfig;

describe("the old one-pick settings read into the kinds' lists", () => {
  beforeEach(() => {
    setRoutingDbPathForTests(":memory:");
  });
  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
  });

  it("puts each pick first in its kind's routable list and names the setting it carried", async () => {
    const carried = await seedKindListsFromConfig(cfg({ judgementModel: "openai/gpt-6-luna", searchProvider: "Brave" }));
    expect(readKindLists("judgement")).toEqual({ routable: ["openai/gpt-6-luna"], notRoutable: [] });
    expect(readKindLists("web-search")).toEqual({ routable: ["brave"], notRoutable: [] });
    expect(carried).toEqual([
      { purpose: "judgement", setting: "agents.defaults.judgementModel" },
      { purpose: "web-search", setting: "tools.web.search.provider" },
    ]);
  });

  it("carries nothing, and reports nothing, for an instance that picked nothing", async () => {
    expect(await seedKindListsFromConfig(cfg({}))).toEqual([]);
    expect(readKindLists("judgement")).toEqual({ routable: [], notRoutable: [] });
  });

  it("run twice, carries a value once: a later boot reports nothing and puts nothing back first", async () => {
    const config = cfg({ judgementModel: "openai/gpt-6-luna" });
    await seedKindListsFromConfig(config);
    // The operator then puts another row first.
    await writeKindLists("judgement", { routable: ["typesafe/jev-1.13.0", "openai/gpt-6-luna"], notRoutable: [] });
    expect(await seedKindListsFromConfig(config)).toEqual([]);
    expect(readKindLists("judgement").routable).toEqual(["typesafe/jev-1.13.0", "openai/gpt-6-luna"]);
  });

  it("keeps the pick ahead of what the operator had already placed, and takes it out of the lower list", async () => {
    await writeKindLists("web-search", { routable: ["tavily"], notRoutable: ["exa", "brave"] });
    await seedKindListsFromConfig(cfg({ searchProvider: "brave" }));
    expect(readKindLists("web-search")).toEqual({ routable: ["brave", "tavily"], notRoutable: ["exa"] });
  });

  it("carries a different value an older writer stored later, at the next boot", async () => {
    await seedKindListsFromConfig(cfg({ searchProvider: "brave" }));
    const carried = await seedKindListsFromConfig(cfg({ searchProvider: "tavily" }));
    expect(carried).toEqual([{ purpose: "web-search", setting: "tools.web.search.provider" }]);
    expect(readKindLists("web-search").routable).toEqual(["tavily", "brave"]);
  });

  it("reads a superseded decision model as its successor, as the judge always did", async () => {
    const restore = installFixtureCatalogue();
    try {
      const judge = fixtureModel("media-judge");
      await seedKindListsFromConfig(cfg({ judgementModel: `${judge.provider}/fixture-judge-legacy` }));
      expect(readKindLists("judgement").routable).toEqual([`${judge.provider}/${judge.id}`]);
    } finally {
      restore();
    }
  });

  it("carries nothing for a decision model named without its provider", async () => {
    expect(await seedKindListsFromConfig(cfg({ judgementModel: "nonsense" }))).toEqual([]);
    expect(readKindLists("judgement")).toEqual({ routable: [], notRoutable: [] });
  });
});
