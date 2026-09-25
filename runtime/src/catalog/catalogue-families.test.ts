import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { modelsHandlers } from "../gateway/server-methods/models.js";
import {
  buildPublishedCatalogue,
  canonicalJson,
  checkFamilyRules,
  checkSourceProviderFile,
  type IndexSource,
  readCatalogueSourceDir,
  readIndexSource,
  readProviderFile,
  readPublishedIndex,
  relativeCostInputFromSources,
  relativeCostsForCatalogue,
} from "./catalogue-format.js";
import { buildCatalogueSnapshot, currentCatalogue, replaceCatalogue } from "./catalogue-holder.js";
import {
  curatedModelGrades,
  curatedPicksForNeed,
  curatedProviderBilling,
  curatedProviderSpeedSource,
  curatedRankingSources,
} from "./curated-models.js";

// Synthetic providers and families only: this suite pins the two groups of
// grades (the model's own, from the index's families, and the model on each
// provider, from its row), the relative cost and the lenient read of both, so it
// must not move when a real model is added, repriced or regraded.

const API = "fixture-fam-api";
const PLAN = "fixture-fam-plan";
const OTHER = "fixture-fam-other";

const price = (input: number, output: number, cacheRead = input) => ({ input, output, cacheRead, cacheWrite: 0 });
const FREE = price(0, 0);

const chatRow = (provider: string, id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: `Fixture ${id}`,
  api: "openai-completions",
  reasoning: false,
  input: ["text"],
  contextWindow: 128_000,
  maxTokens: 8_192, // secret-scan-ok: model output limit
  cost: price(1, 5, 0.1),
  tokenizerFamily: provider,
  capabilities: { agentic: "native", vision: "unsupported" },
  effort: { levels: ["off"], native: "off", default: "off" },
  ...extra,
});

const file = (provider: string, models: unknown[], extra: Record<string, unknown> = {}) => ({
  provider,
  models,
  superseded: {},
  removed: [],
  disabled: [],
  ...extra,
});

const SOURCES = [
  {
    name: "Fixture Bench",
    url: "https://bench.example/data",
    licence: "CC BY 4.0",
    credit: "Fixture Bench, published online.",
    readAt: "2026-09-25",
    covers: ["global"],
  },
];

const FAMILIES = {
  "fixture-big": {
    name: "Fixture Big",
    grades: { overall: 8, reasoning: 9, coding: 7, agent: 6 },
    evidence: "independent",
    reference: `${API}/big`,
  },
  "fixture-small": {
    name: "Fixture Small",
    grades: { overall: 4, coding: 3 },
    evidence: { overall: "independent", coding: "maker-reported" },
    reference: `${API}/small`,
  },
  "fixture-listed": { name: "Fixture Listed", listPrice: { input: 2, output: 10, cacheRead: 0.2 } },
  "fixture-hosted": { name: "Fixture Hosted", grades: { overall: 5 }, evidence: "maker-reported" },
};

// API: per-token rows with prices; big is 8x small's blend. PLAN: every row free,
// costed from its family. OTHER: a third party pricing the hosted model twice.
const apiFile = () =>
  file(
    API,
    [
      chatRow(API, "big", {
        recommended: true,
        family: "fixture-big",
        cost: price(8, 40, 0.8),
        grades: { power: 8, speed: 3 },
      }),
      chatRow(API, "small", { family: "fixture-small", grades: { power: 4, speed: 7, tokensPerSecond: 150 } }),
      chatRow(API, "nameless", { grades: { power: 2, speed: 5 } }),
    ],
    {
      billing: { perToken: true, plan: false },
      speedSource: { basis: "measured", url: "https://bench.example/speeds", readAt: "2026-09-25" },
    },
  );
const planFile = () =>
  file(
    PLAN,
    [
      chatRow(PLAN, "plan-big", {
        recommended: true,
        family: "fixture-big",
        cost: FREE,
        grades: { power: 8, speed: 2 },
      }),
      chatRow(PLAN, "plan-small", {
        family: "fixture-small",
        cost: FREE,
        grades: { power: 4, speed: 6, speedBasis: "borrowed" },
      }),
      chatRow(PLAN, "plan-listed", { family: "fixture-listed", cost: FREE, grades: { power: 5, speed: 5 } }),
      chatRow(PLAN, "plan-hosted", { family: "fixture-hosted", cost: FREE, grades: { power: 5, speed: 5 } }),
      chatRow(PLAN, "plan-unknown", { cost: FREE, grades: { power: 3, speed: 5 } }),
    ],
    {
      account: { billingNote: "Every account is on a plan.", plan: "always" },
      billing: { perToken: false, plan: true, overage: "none" },
      speedSource: { basis: "borrowed", note: "Nothing measures this plan's endpoints." },
    },
  );
const otherFile = () =>
  file(OTHER, [
    chatRow(OTHER, "hosted-a", {
      recommended: true,
      family: "fixture-hosted",
      cost: price(1, 1, 1),
      grades: { power: 5, speed: 6 },
    }),
    chatRow(OTHER, "hosted-b", { family: "fixture-hosted", cost: price(3, 3, 3), grades: { power: 5, speed: 6 } }),
  ]);

const index = (extra: Record<string, unknown> = {}): IndexSource =>
  ({
    schemaVersion: 1,
    revision: 7,
    news: null,
    providers: [API, PLAN, OTHER],
    rankingSources: SOURCES,
    families: FAMILIES,
    ...extra,
  }) as IndexSource;

const files = () =>
  new Map<string, unknown>([
    [API, apiFile()],
    [PLAN, planFile()],
    [OTHER, otherFile()],
  ]);

const errorsOfFile = (raw: unknown, provider = API) => {
  const read = readProviderFile(raw, { provider });
  return read.ok ? [] : read.errors;
};
const errorsOfIndex = (raw: unknown) => {
  const read = readIndexSource(raw);
  return read.ok ? [] : read.errors;
};

describe("the index's families and ranking sources", () => {
  it("reads a valid index, and the published index carries both", () => {
    expect(errorsOfIndex(index())).toEqual([]);
    const published = buildPublishedCatalogue(index(), files());
    expect(published.index.families).toEqual(FAMILIES);
    expect(published.index.rankingSources).toEqual(SOURCES);
    const read = readPublishedIndex(JSON.parse(published.indexBytes));
    expect(read.ok && read.value.families).toEqual(FAMILIES);
  });

  it("publishes an index with neither byte for byte as before", () => {
    const plain = { schemaVersion: 1, revision: 7, news: null, providers: [OTHER] } as IndexSource;
    const plainFiles = new Map<string, unknown>([
      [OTHER, file(OTHER, [chatRow(OTHER, "only", { recommended: true })])],
    ]);
    const published = buildPublishedCatalogue(plain, plainFiles);
    expect(published.indexBytes).not.toContain("families");
    expect(published.indexBytes).not.toContain("rankingSources");
  });

  it("refuses a malformed family", () => {
    const at = "index.families";
    const with1 = (family: unknown, id = "fixture-x") => errorsOfIndex(index({ families: { [id]: family } }));
    expect(with1({ name: "X" }, "Not An Id")).toEqual([
      `${at}: "Not An Id" is not a family id (lower case, digits, dots and hyphens)`,
    ]);
    expect(with1({ name: "X", grades: { overall: 11 }, evidence: "independent" })).toEqual([
      `${at}.fixture-x.grades.overall must be a whole number from 0 to 10`,
    ]);
    expect(with1({ name: "X", grades: { overall: 5, charm: 3 }, evidence: "independent" })).toEqual([
      `${at}.fixture-x.grades: unknown field "charm"`,
    ]);
    expect(with1({ name: "X", grades: { overall: 5 } })).toEqual([
      `${at}.fixture-x.evidence must be independent or maker-reported, or one of them per grade`,
    ]);
    expect(with1({ name: "X", grades: { overall: 5, coding: 4 }, evidence: { overall: "independent" } })).toEqual([
      `${at}.fixture-x.evidence must name exactly its grades (overall, coding), or be one value for all`,
    ]);
    expect(with1({ name: "X", evidence: "independent" })).toEqual([
      `${at}.fixture-x.evidence says where grades come from, and the family has none`,
    ]);
    expect(with1({ name: "X", reference: "no-slash" })).toEqual([`${at}.fixture-x.reference must be <provider>/<id>`]);
    expect(with1({ name: "X", listPrice: { input: 0, output: 0, cacheRead: 0 } })).toEqual([
      `${at}.fixture-x.listPrice is $0; leave it out`,
    ]);
  });

  it("refuses a malformed ranking source", () => {
    const [source] = SOURCES;
    expect(errorsOfIndex(index({ rankingSources: [{ ...source, covers: ["vibes"] }] }))).toEqual([
      'index.rankingSources[0].covers[0] must be one of global, power, speed, not "vibes"',
    ]);
    expect(errorsOfIndex(index({ rankingSources: [{ ...source, readAt: "yesterday" }] }))).toEqual([
      "index.rankingSources[0].readAt must be the calendar date YYYY-MM-DD its data was read",
    ]);
    expect(errorsOfIndex(index({ rankingSources: [source, source] }))).toEqual([
      "index: rankingSources names a source twice",
    ]);
  });
});

describe("the rules between families and rows", () => {
  const input = (families: Record<string, unknown>, rows: Array<Record<string, unknown>>) => ({
    families: families as never,
    providers: [{ id: API, models: rows as never, disabled: [] }],
  });

  it("holds every row's family to the index, every family to a row, and a reference to its own family", () => {
    expect(
      checkFamilyRules(
        input({ "fixture-a": { name: "A", reference: `${API}/b` }, "fixture-unused": { name: "U" } }, [
          { id: "a", family: "fixture-a" },
          { id: "b", family: "fixture-b" },
        ]),
      ),
    ).toEqual([
      `${API}/b names family "fixture-b", which the index does not have`,
      `index.families.fixture-a.reference ${API}/b is not a row of this family`,
      "index.families.fixture-unused: no row names it; remove it or name it on its rows",
    ]);
    expect(
      checkFamilyRules(
        input({ "fixture-a": { name: "A", reference: `${API}/gone` } }, [{ id: "a", family: "fixture-a" }]),
      ),
    ).toEqual([`index.families.fixture-a.reference ${API}/gone is not a row of the catalogue`]);
  });

  it("writes the maker's price once: no list price beside a priced reference row", () => {
    const listed = { name: "A", reference: `${API}/a`, listPrice: { input: 1, output: 1, cacheRead: 1 } };
    expect(
      checkFamilyRules(input({ "fixture-a": listed }, [{ id: "a", family: "fixture-a", cost: price(1, 2) }])),
    ).toEqual([`index.families.fixture-a.listPrice repeats the price its reference row ${API}/a carries`]);
    expect(checkFamilyRules(input({ "fixture-a": listed }, [{ id: "a", family: "fixture-a", cost: FREE }]))).toEqual(
      [],
    );
  });

  it("is held to them where a source directory is read, so the build and the lock refuse them", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "catalogue-families-"));
    try {
      fs.writeFileSync(path.join(dir, "index.jsonc"), JSON.stringify({ ...index(), providers: [API] }));
      fs.writeFileSync(path.join(dir, `${API}.jsonc`), JSON.stringify(apiFile()));
      // A test fixture's directory is read without them; the lock and the build read with them.
      expect(readCatalogueSourceDir(dir).ok).toBe(true);
      const read = readCatalogueSourceDir(dir, { familyRules: true });
      expect(read.ok ? [] : read.errors).toEqual([
        `${dir}: index.families.fixture-listed: no row names it; remove it or name it on its rows`,
        `${dir}: index.families.fixture-hosted: no row names it; remove it or name it on its rows`,
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a provider's billing and speed source, and a row's speed facts", () => {
  it("reads them where they are well formed", () => {
    expect(errorsOfFile(apiFile())).toEqual([]);
    expect(errorsOfFile(planFile(), PLAN)).toEqual([]);
  });

  it("refuses billing that sells nothing, or an overage with no plan", () => {
    expect(errorsOfFile({ ...apiFile(), billing: { perToken: false, plan: false } })).toEqual([
      `${API}.billing bills neither per token nor by plan`,
    ]);
    expect(errorsOfFile({ ...apiFile(), billing: { perToken: true, plan: false, overage: "none" } })).toEqual([
      `${API}.billing.overage says what happens past a plan, and the provider sells none`,
    ]);
  });

  it("asks a measured or claimed speed for its page and the date it was read", () => {
    expect(errorsOfFile({ ...apiFile(), speedSource: { basis: "measured" } })).toEqual([
      `${API}.speedSource.url must name the page a measured speed comes from`,
    ]);
    expect(errorsOfFile({ ...apiFile(), speedSource: { basis: "claim", url: "https://bench.example/x" } })).toEqual([
      `${API}.speedSource.readAt must be the calendar date YYYY-MM-DD its page was read`,
    ]);
    expect(errorsOfFile({ ...apiFile(), speedSource: { basis: "label" } })).toEqual([
      `${API}.speedSource.basis must be one of measured, claim, borrowed, estimate, not "label"`,
    ]);
  });

  it("checks a row's family id and speed facts", () => {
    const row = (extra: Record<string, unknown>) =>
      errorsOfFile(file(API, [chatRow(API, "r", { recommended: true, ...extra })]));
    expect(row({ family: "Big Model" })).toEqual([
      `${API}.models[0] (r).family must be a family id (lower case, digits, dots and hyphens)`,
    ]);
    expect(row({ grades: { power: 5, speed: 5, tokensPerSecond: 0, speedBasis: "vibes" } })).toEqual([
      `${API}.models[0] (r).grades.tokensPerSecond must be a number above 0`,
      `${API}.models[0] (r).grades.speedBasis must be one of measured, claim, borrowed, estimate, not "vibes"`,
    ]);
    expect(row({ grades: { power: 5, speed: 5, onPlan: {} } })).toEqual([
      `${API}.models[0] (r).grades.onPlan must name the power or speed a plan changes; leave it out otherwise`,
    ]);
    // Relative cost is the runtime's own reading of the catalogue: a file never carries one.
    expect(row({ grades: { power: 5, speed: 5, onPlan: { speed: 3 }, relativeCost: 2 } })).toEqual([
      `${API}.models[0] (r).grades: unknown field "relativeCost"`,
    ]);
  });

  it("refuses billing that disagrees with the account block", () => {
    expect(checkSourceProviderFile(PLAN, { ...planFile(), billing: { perToken: true, plan: true } })).toEqual([
      `${PLAN}.billing says perToken true and plan true, but its account block means perToken false and plan true`,
    ]);
    expect(
      checkSourceProviderFile(API, {
        ...apiFile(),
        account: { billingNote: "A sign-in is a plan.", plan: "oauth" },
        billing: { perToken: true, plan: true },
      }),
    ).toEqual([]);
    expect(checkSourceProviderFile(PLAN, planFile())).toEqual([]);
  });
});

describe("the relative cost", () => {
  const costs = () => relativeCostsForCatalogue(relativeCostInputFromSources(index(), files()));

  it("is never published: a provider file stays what its own rows say, whatever other providers charge", () => {
    const published = buildPublishedCatalogue(index(), files());
    for (const provider of published.providers) {
      expect(provider.bytes).not.toContain("relativeCost");
    }
    // Repricing the maker's row moves no other provider's published bytes.
    const repriced = files();
    const api = apiFile();
    repriced.set(API, {
      ...api,
      models: api.models.map((row) => ({ ...(row as Record<string, unknown>), cost: price(9, 9, 9) })),
    });
    const again = buildPublishedCatalogue(index(), repriced);
    const bytes = (catalogue: typeof published, id: string) => catalogue.providers.find((p) => p.id === id)?.bytes;
    expect(bytes(again, PLAN)).toBe(bytes(published, PLAN));
    expect(bytes(again, API)).not.toBe(bytes(published, API));
  });

  it("counts one point per doubling from the provider's cheapest, on its own price", () => {
    const grades = costs();
    expect(grades.get(`${API}/small`)).toMatchObject({ relativeCost: 0, relativeCostBasis: "price" });
    // big's blend is 8x small's (0.77 against 6.16 per 1M): three doublings.
    expect(grades.get(`${API}/big`)).toMatchObject({ relativeCost: 3, relativeCostBasis: "price" });
    expect(grades.get(`${API}/nameless`)).toMatchObject({ relativeCost: 0, relativeCostBasis: "price" });
  });

  it("costs a plan row at its maker's price, else the family's list price, else other providers' median", () => {
    const grades = costs();
    expect(grades.get(`${PLAN}/plan-small`)).toMatchObject({ relativeCost: 0, relativeCostBasis: "maker-price" });
    expect(grades.get(`${PLAN}/plan-big`)).toMatchObject({ relativeCost: 3, relativeCostBasis: "maker-price" });
    // The list price blends to 1.54 per 1M, twice small's maker price: one point.
    expect(grades.get(`${PLAN}/plan-listed`)).toMatchObject({ relativeCost: 1, relativeCostBasis: "maker-price" });
    // The median of 1.0 and 3.0 per 1M on the other provider: 2.0, about 2.6x.
    expect(grades.get(`${PLAN}/plan-hosted`)).toMatchObject({ relativeCost: 1, relativeCostBasis: "estimate" });
    // No family, so no price to go on.
    expect(grades.get(`${PLAN}/plan-unknown`)).toBeUndefined();
  });

  it("calls a plan-only provider's own rate a plan rate, and holds the grade between 0 and 10", () => {
    const rates = relativeCostsForCatalogue({
      providers: [
        {
          id: "credits",
          billing: { perToken: false, plan: true },
          models: [
            { id: "cheap", cost: price(0.001, 0.001), grades: {} },
            { id: "dear", cost: price(100, 100), grades: {} },
          ],
          disabled: [{ id: "paused", cost: price(0.0001, 0.0001), grades: {} }],
        },
      ],
    });
    expect(rates.get("credits/cheap")).toEqual({ relativeCost: 0, relativeCostBasis: "plan-rate" });
    expect(rates.get("credits/dear")).toEqual({ relativeCost: 10, relativeCostBasis: "plan-rate" });
    // A disabled row cheaper than every current one is held at 0.
    expect(rates.get("credits/paused")).toEqual({ relativeCost: 0, relativeCostBasis: "plan-rate" });
  });
});

describe("the two groups a reader sees", () => {
  let restore: (() => void) | undefined;
  afterEach(() => {
    restore?.();
    restore = undefined;
  });

  const install = (source: IndexSource = index(), raw = files()) => {
    const published = buildPublishedCatalogue(source, raw);
    const snapshot = buildCatalogueSnapshot({
      index: published.index,
      indexBytes: published.indexBytes,
      files: new Map(published.providers.map((provider) => [provider.id, provider.bytes])),
      origin: "bundled",
    });
    if (!snapshot.ok) {
      throw new Error(snapshot.errors.join("\n"));
    }
    const previous = currentCatalogue();
    replaceCatalogue(snapshot.value);
    restore = () => replaceCatalogue(previous);
  };

  it("gives a row its family's grades with the evidence for each, and the reference speed from the maker's row", () => {
    install();
    expect(curatedModelGrades(PLAN, "plan-big")?.global).toEqual({
      family: "fixture-big",
      name: "Fixture Big",
      overall: 8,
      reasoning: 9,
      coding: 7,
      agent: 6,
      // big's speed on the API, not this plan row's 2.
      speed: 3,
      evidence: { overall: "independent", reasoning: "independent", coding: "independent", agent: "independent" },
      reference: `${API}/big`,
    });
    expect(curatedModelGrades(API, "small")?.global).toMatchObject({
      overall: 4,
      coding: 3,
      speed: 7,
      evidence: { overall: "independent", coding: "maker-reported" },
    });
  });

  it("says a row has no global grades when it names no family, or its family has neither grades nor a reference", () => {
    install();
    expect(curatedModelGrades(API, "nameless")?.global).toBeNull();
    expect(curatedModelGrades(PLAN, "plan-listed")?.global).toBeNull();
    expect(curatedModelGrades(PLAN, "plan-hosted")?.global).toMatchObject({ overall: 5 });
    expect(curatedModelGrades(PLAN, "plan-hosted")?.global).not.toHaveProperty("speed");
  });

  it("gives the provider group the computed costs, the speed facts and the speed basis", () => {
    install();
    expect(curatedModelGrades(API, "small")?.provider).toEqual({
      power: 4,
      speed: 7,
      cost: 6,
      relativeCost: 0,
      relativeCostBasis: "price",
      tokensPerSecond: 150,
      speedBasis: "measured",
    });
    // A row's own basis overrides its provider's; the plan's rows cost nothing per token.
    expect(curatedModelGrades(PLAN, "plan-small")?.provider).toMatchObject({
      cost: 0,
      relativeCostBasis: "maker-price",
      speedBasis: "borrowed",
    });
    expect(curatedModelGrades(OTHER, "hosted-a")?.provider).not.toHaveProperty("speedBasis");
  });

  it("answers the ranking sources over models.rankingSources, for the model card", async () => {
    install();
    const respond = vi.fn();
    await modelsHandlers["models.rankingSources"]({
      params: {},
      respond: respond as never,
      context: {} as never,
      client: null,
      req: { type: "req", id: "req-1", method: "models.rankingSources" },
      isWebchatConnect: () => false,
    });
    expect(respond).toHaveBeenCalledWith(true, { sources: SOURCES }, undefined);
  });

  it("answers the ranking sources, billing and speed source", () => {
    install();
    expect(curatedRankingSources()).toEqual(SOURCES);
    expect(curatedProviderBilling(PLAN)).toEqual({ perToken: false, plan: true, overage: "none" });
    expect(curatedProviderSpeedSource(API)).toEqual({
      basis: "measured",
      url: "https://bench.example/speeds",
      readAt: "2026-09-25",
    });
    expect(curatedProviderBilling(OTHER)).toBeUndefined();
  });

  it("ranks picks on the provider group alone: global grades change no pick", () => {
    install();
    const before = curatedPicksForNeed("cheap", { providers: [API, OTHER] });
    const flipped = Object.fromEntries(
      Object.entries(FAMILIES).map(([id, family]) => [
        id,
        "grades" in family
          ? { ...family, grades: { overall: 10 - (family.grades.overall ?? 0) }, evidence: "independent" }
          : family,
      ]),
    );
    restore?.();
    install(index({ families: flipped }));
    expect(curatedPicksForNeed("cheap", { providers: [API, OTHER] })).toEqual(before);
  });
});

describe("the lenient read of what this runtime does not know", () => {
  const leniently = (raw: unknown, provider = API) => readProviderFile(raw, { provider, lenient: true });

  it("sets aside a family or source it cannot read, keeps the rest, and names each", () => {
    const published = JSON.parse(buildPublishedCatalogue(index(), files()).indexBytes) as Record<string, unknown>;
    const families = published.families as Record<string, Record<string, unknown>>;
    families["fixture-big"] = { ...families["fixture-big"], sparkle: true, grades: { overall: 8, charm: 9 } };
    families["fixture-small"] = { ...families["fixture-small"], evidence: "hearsay" };
    published.rankingSources = [{ ...SOURCES[0], covers: ["global", "vibes"], mood: "calm" }, { name: "Broken" }];
    const read = readPublishedIndex(published, { lenient: true });
    expect(read.ok).toBe(true);
    if (!read.ok) {
      return;
    }
    expect(read.value.families?.["fixture-big"]).toEqual({
      name: "Fixture Big",
      grades: { overall: 8 },
      evidence: "independent",
      reference: `${API}/big`,
    });
    expect(read.value.families).not.toHaveProperty("fixture-small");
    expect(read.value.rankingSources).toEqual([{ ...SOURCES[0], covers: ["global"] }]);
    expect(read.ignored).toEqual(
      expect.arrayContaining([
        "index.families.fixture-big: unknown field sparkle",
        "index.families.fixture-big: unknown field grades.charm",
        'index.families.fixture-small set aside, because index.families.fixture-small.evidence must be one of independent, maker-reported, not "hearsay"',
        'index.rankingSources[0]: unknown covers member "vibes"',
      ]),
    );
  });

  it("sets aside billing or a speed source it cannot read, and a row's speed facts one by one", () => {
    const raw = {
      ...apiFile(),
      billing: { perToken: "sometimes", plan: false },
      speedSource: { basis: "label" },
      models: [
        chatRow(API, "r", {
          recommended: true,
          family: "Not An Id",
          grades: {
            power: 5,
            speed: 5,
            tokensPerSecond: -3,
            speedBasis: "vibes",
            onPlan: { speed: 99 },
            relativeCost: 4,
          },
        }),
      ],
    };
    const read = leniently(raw);
    expect(read.ok).toBe(true);
    if (!read.ok) {
      return;
    }
    expect(read.value.billing).toBeUndefined();
    expect(read.value.speedSource).toBeUndefined();
    expect(read.value.models[0]?.family).toBeUndefined();
    expect(read.value.models[0]?.grades).toEqual({ power: 5, speed: 5 });
    expect(read.ignored).toEqual(
      expect.arrayContaining([
        `${API}: billing set aside, because ${API}.billing.perToken must be true or false`,
        `${API}: speedSource set aside, because ${API}.speedSource.basis must be one of measured, claim, borrowed, estimate, not "label"`,
        `${API}/r: family dropped, because it is not a family id`,
        `${API}/r: grades.tokensPerSecond dropped, because it is not a number above 0`,
        `${API}/r: unknown field grades.relativeCost`,
      ]),
    );
  });

  it("reads a published catalogue with families through a strict and a lenient read alike", () => {
    const published = buildPublishedCatalogue(index(), files());
    for (const lenient of [false, true]) {
      const snapshot = buildCatalogueSnapshot({
        index: published.index,
        indexBytes: published.indexBytes,
        files: new Map(published.providers.map((provider) => [provider.id, provider.bytes])),
        origin: "cache",
        lenient,
      });
      expect(snapshot.ok ? [] : snapshot.errors).toEqual([]);
      expect(snapshot.ok && snapshot.value.ignored).toBeFalsy();
    }
    expect(canonicalJson(published.index.families)).toBe(canonicalJson(FAMILIES));
  });
});
