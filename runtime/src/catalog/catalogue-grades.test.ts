import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  blendedPricePerMillion,
  buildPublishedCatalogue,
  canonicalJson,
  checkSourceProviderFile,
  costGrade,
  GRADE_MAX,
  publishedProviderFile,
  readCatalogueSourceDir,
  readProviderFile,
} from "./catalogue-format.js";
import { buildCatalogueSnapshot, currentCatalogue, replaceCatalogue } from "./catalogue-holder.js";
import { curatedModelGrades, curatedRowsForProvider, toModelDefinition, toModelEntry } from "./curated-models.js";

// Synthetic rows only: this suite pins the grades' format and the cost scale,
// so it must not move when a real model is added, repriced or retired.
const PROVIDER = "fixture-grades";

const price = (input: number, output: number, cacheRead = input) => ({ input, output, cacheRead, cacheWrite: 0 });

const chatRow = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: `Fixture ${id}`,
  api: "openai-completions",
  reasoning: false,
  input: ["text"],
  contextWindow: 128_000,
  maxTokens: 8_192, // secret-scan-ok: model output limit
  cost: price(1, 5, 0.1),
  tokenizerFamily: PROVIDER,
  capabilities: { agentic: "native", vision: "unsupported" },
  effort: { levels: ["off"], native: "off", default: "off" },
  ...extra,
});

const providerFile = (overrides: Record<string, unknown> = {}) => ({
  provider: PROVIDER,
  models: [
    chatRow("graded", { recommended: true, grades: { power: 6, speed: 7 } }),
    chatRow("ungraded"),
    chatRow("free", { cost: price(0, 0), grades: { power: 3, speed: 9 } }),
  ],
  superseded: {},
  removed: [],
  disabled: [chatRow("paused", { grades: { power: 2, speed: 8 } })],
  ...overrides,
});

const errorsOf = (raw: unknown) => {
  const result = readProviderFile(raw, { provider: PROVIDER });
  return result.ok ? [] : result.errors;
};

const withRow = (row: Record<string, unknown>) => providerFile({ models: [{ ...row, recommended: true }] });

/** A provider file as the shipped catalogue has it: how it bills, where its speeds come from, and each graded row's family. */
const SHIPPED = {
  billing: { perToken: true, plan: false },
  speedSource: { basis: "borrowed", note: "fixture" },
};
const withFamilies = (rows: unknown) =>
  (rows as Array<Record<string, unknown>>).map((row) =>
    row.grades ? { family: `fixture-${String(row.id)}`, ...row } : row,
  );
const shippedFile = (overrides: Record<string, unknown> = {}) => {
  const file = providerFile({ ...SHIPPED, ...overrides });
  return { ...file, models: withFamilies(file.models), disabled: withFamilies(file.disabled) };
};

describe("the cost grade", () => {
  it("blends the price as Artificial Analysis does: 7 parts cached input, 2 input, 1 output", () => {
    // AA publishes $0.77 for a $1 / $5 model whose cached input is $0.10.
    expect(blendedPricePerMillion(price(1, 5, 0.1))).toBeCloseTo(0.77, 10);
    expect(blendedPricePerMillion(price(2, 10, 2))).toBeCloseTo((7 * 2 + 2 * 2 + 10) / 10, 10);
  });

  it("is 0 only for a row that costs nothing per token", () => {
    expect(costGrade(price(0, 0))).toBe(0);
    expect(costGrade(price(0.0001, 0.0001))).toBe(1);
  });

  it("goes up one point for each doubling of the blended price from $0.02", () => {
    // Every price here costs the same per token in all three parts, so the blend is the price itself.
    expect(costGrade(price(0.02, 0.02))).toBe(1);
    expect(costGrade(price(0.04, 0.04))).toBe(2);
    expect(costGrade(price(0.32, 0.32))).toBe(5);
    expect(costGrade(price(2.56, 2.56))).toBe(8);
    expect(costGrade(price(5.12, 5.12))).toBe(9);
  });

  it("rounds to the nearest point, so a band's edge sits half a doubling from its centre", () => {
    const edge = (grade: number) => 0.02 * 2 ** (grade - 1.5);
    for (let grade = 2; grade <= GRADE_MAX; grade += 1) {
      expect(costGrade(price(edge(grade) * 0.999, edge(grade) * 0.999)), `below ${grade}`).toBe(grade - 1);
      expect(costGrade(price(edge(grade) * 1.001, edge(grade) * 1.001)), `at ${grade}`).toBe(grade);
    }
  });

  it("holds between 1 and 10 at the ends of the scale", () => {
    expect(costGrade(price(0.000_001, 0.000_001))).toBe(1);
    expect(costGrade(price(7.3, 7.3))).toBe(GRADE_MAX);
    expect(costGrade(price(500, 2000))).toBe(GRADE_MAX);
  });
});

describe("the grades in the schema", () => {
  it("accepts power and speed on a row, and leaves an ungraded row alone", () => {
    expect(errorsOf(providerFile())).toEqual([]);
  });

  it("needs both power and speed, each a whole number from 0 to 10, and nothing else", () => {
    const at = `${PROVIDER}.models[0] (graded).grades`;
    expect(errorsOf(withRow(chatRow("graded", { grades: { power: 6 } })))).toEqual([`${at}: missing "speed"`]);
    expect(errorsOf(withRow(chatRow("graded", { grades: { power: 6.5, speed: 11 } })))).toEqual([
      `${at}.power must be a whole number from 0 to 10`,
      `${at}.speed must be a whole number from 0 to 10`,
    ]);
    expect(errorsOf(withRow(chatRow("graded", { grades: { power: -1, speed: "fast" } })))).toEqual([
      `${at}.power must be a whole number from 0 to 10`,
      `${at}.speed must be a whole number from 0 to 10`,
    ]);
    expect(errorsOf(withRow(chatRow("graded", { grades: { power: 6, speed: 7, quality: 5 } })))).toEqual([
      `${at}: unknown field "quality"`,
    ]);
    expect(errorsOf(withRow(chatRow("graded", { grades: [6, 7] })))).toEqual([`${at} must be an object`]);
  });

  it("takes a power with thinking off only on a row that can turn it off, and never above its power", () => {
    const at = `${PROVIDER}.models[0] (graded).grades.powerOff`;
    const thinks = { levels: ["off", "high"], native: "off", default: "high" };
    expect(
      errorsOf(withRow(chatRow("graded", { effort: thinks, grades: { power: 6, speed: 7, powerOff: 4 } }))),
    ).toEqual([]);
    expect(errorsOf(withRow(chatRow("graded", { grades: { power: 6, speed: 7, powerOff: 4 } })))).toEqual([
      `${at} is power with thinking off, and the row cannot turn thinking off`,
    ]);
    expect(
      errorsOf(withRow(chatRow("graded", { effort: thinks, grades: { power: 4, speed: 7, powerOff: 5 } }))),
    ).toEqual([`${at} cannot be above power: thinking off is never the stronger setting`]);
  });

  it("takes a published cost grade only when it is the one the row's price gives", () => {
    const at = `${PROVIDER}.models[0] (graded).grades.cost`;
    expect(errorsOf(withRow(chatRow("graded", { grades: { power: 6, speed: 7, cost: 6 } })))).toEqual([]);
    expect(errorsOf(withRow(chatRow("graded", { grades: { power: 6, speed: 7, cost: 3 } })))).toEqual([
      `${at} must be 6, the grade its cost gives, not 3`,
    ]);
    const noPrice = chatRow("graded", { grades: { power: 6, speed: 7, cost: 6 } }) as Record<string, unknown>;
    delete noPrice.api;
    delete noPrice.cost;
    expect(errorsOf(withRow(noPrice))).toEqual([`${at} is computed from cost, and the row has none`]);
  });
});

describe("the published form", () => {
  const index = { schemaVersion: 1, revision: 3, news: null, providers: [PROVIDER] };
  const publishedRows = (raw: unknown) => {
    const [provider] = buildPublishedCatalogue(index, new Map([[PROVIDER, raw]])).providers;
    return JSON.parse(provider?.bytes ?? "{}") as {
      models: Array<{ id: string; grades?: unknown }>;
      disabled: Array<{ id: string; grades?: unknown }>;
    };
  };

  it("writes the cost grade into every graded row with a price, current or disabled", () => {
    const file = publishedRows(providerFile());
    expect(file.models.map((row) => [row.id, row.grades])).toEqual([
      ["graded", { power: 6, speed: 7, cost: 6 }],
      ["ungraded", undefined],
      ["free", { power: 3, speed: 9, cost: 0 }],
    ]);
    expect(file.disabled.map((row) => [row.id, row.grades])).toEqual([["paused", { power: 2, speed: 8, cost: 6 }]]);
  });

  it("publishes a file with no grades byte for byte as before", () => {
    const plain = providerFile({ models: [chatRow("only", { recommended: true })], disabled: [] });
    const [provider] = buildPublishedCatalogue(index, new Map([[PROVIDER, plain]])).providers;
    expect(provider?.bytes).toBe(canonicalJson(plain));
  });

  it("passes the strict schema, and leaves a file already published unchanged", () => {
    const published = publishedProviderFile(providerFile());
    expect(errorsOf(published)).toEqual([]);
    expect(canonicalJson(publishedProviderFile(published))).toBe(canonicalJson(published));
  });
});

describe("the authored form", () => {
  it("refuses a cost grade written by hand, which only publishing computes", () => {
    const authored = providerFile({ disabled: [chatRow("paused", { grades: { power: 2, speed: 8, cost: 6 } })] });
    expect(checkSourceProviderFile(PROVIDER, authored)).toEqual([
      `${PROVIDER}.disabled[0] (paused).grades.cost is computed from the row's cost when the catalogue is published; leave it out`,
    ]);
    expect(checkSourceProviderFile(PROVIDER, providerFile())).toEqual([]);
  });

  it("asks grades of every row that dispatches and can chat, current or disabled, when the catalogue ships", () => {
    const file = shippedFile();
    expect(checkSourceProviderFile(PROVIDER, file, { requireGrades: true })).toEqual([
      `${PROVIDER}.models[1] (ungraded) dispatches but carries no grades: add its power and speed (dev-skills/models-runbook, "Provider grades")`,
    ]);
    // A test fixture is not held to it: its rows carry grades only where a test needs them.
    expect(checkSourceProviderFile(PROVIDER, providerFile())).toEqual([]);
    const specialist = chatRow("search-only", {
      capabilities: { agentic: "limited", chat: "unsupported", vision: "unsupported" },
    });
    const display = chatRow("display-only") as Record<string, unknown>;
    delete display.api;
    delete display.cost;
    const pausedUngraded = chatRow("paused-ungraded");
    expect(
      checkSourceProviderFile(
        PROVIDER,
        shippedFile({
          models: [chatRow("graded", { recommended: true, grades: { power: 6, speed: 7 } }), specialist, display],
          disabled: [pausedUngraded],
        }),
        { requireGrades: true },
      ),
    ).toEqual([
      `${PROVIDER}.disabled[0] (paused-ungraded) dispatches but carries no grades: add its power and speed (dev-skills/models-runbook, "Provider grades")`,
    ]);
  });

  it("asks a family of every graded row, and billing and a speed source of every chat provider, when the catalogue ships", () => {
    // No billing, no speed source, and a disabled row with grades but no family.
    const unnamed = providerFile({
      models: withFamilies([chatRow("graded", { recommended: true, grades: { power: 6, speed: 7 } })]),
      disabled: [chatRow("paused", { grades: { power: 2, speed: 8 } })],
    });
    expect(checkSourceProviderFile(PROVIDER, unnamed, { requireGrades: true })).toEqual([
      `${PROVIDER}.disabled[0] (paused) carries grades but no family: name the model's family from index.jsonc (dev-skills/models-runbook, "Global grades")`,
      `${PROVIDER} serves chat models but has no billing: say how it bills, per token, by plan or both, as its account block does (dev-skills/models-runbook, "Billing")`,
      `${PROVIDER} serves chat models but has no speedSource: say where its rows' speeds come from (dev-skills/models-runbook, "Speed")`,
    ]);
    expect(checkSourceProviderFile(PROVIDER, shippedFile(), { requireGrades: false })).toEqual([]);
    expect(checkSourceProviderFile(PROVIDER, unnamed)).toEqual([]);
    // A provider with only kind models, or only rows that never chat, carries neither.
    const display = chatRow("display-only") as Record<string, unknown>;
    delete display.api;
    delete display.cost;
    const kindsOnly = providerFile({ models: [], disabled: [] });
    const displayOnly = providerFile({ models: [{ ...display, recommended: true }], disabled: [] });
    expect(checkSourceProviderFile(PROVIDER, kindsOnly, { requireGrades: true })).toEqual([]);
    expect(checkSourceProviderFile(PROVIDER, displayOnly, { requireGrades: true })).toEqual([]);
  });

  it("is held to that where a source directory is read, so the build and the lock refuse it too", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "catalogue-grades-"));
    try {
      fs.writeFileSync(
        path.join(dir, "index.jsonc"),
        JSON.stringify({ schemaVersion: 1, revision: 1, news: null, providers: [PROVIDER] }),
      );
      const authored = withRow(chatRow("graded", { grades: { power: 6, speed: 7, cost: 6 } }));
      fs.writeFileSync(path.join(dir, `${PROVIDER}.jsonc`), JSON.stringify(authored));
      const read = readCatalogueSourceDir(dir);
      expect(read.ok ? [] : read.errors).toEqual([
        `${dir}: ${PROVIDER}.models[0] (graded).grades.cost is computed from the row's cost when the catalogue is published; leave it out`,
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the grades a reader sees", () => {
  let restore: (() => void) | undefined;
  afterEach(() => {
    restore?.();
    restore = undefined;
  });

  const install = (raw: unknown) => {
    const index = { schemaVersion: 1, revision: 3, news: null, providers: [PROVIDER] };
    const published = buildPublishedCatalogue(index, new Map([[PROVIDER, raw]]));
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

  const onProvider = (grades: Record<string, unknown>) => ({ global: null, provider: grades });
  const priced = { relativeCost: 0, relativeCostBasis: "price" };

  it("carries power, speed and the computed cost and relative cost on both projections, as the provider group", () => {
    install(providerFile());
    const [graded, ungraded, free] = curatedRowsForProvider(PROVIDER);
    expect(graded && toModelEntry(graded).grades).toEqual(onProvider({ power: 6, speed: 7, cost: 6, ...priced }));
    expect(graded && toModelDefinition(graded).grades).toEqual(onProvider({ power: 6, speed: 7, cost: 6, ...priced }));
    expect(free && toModelEntry(free).grades).toEqual(onProvider({ power: 3, speed: 9, cost: 0 }));
    expect(ungraded && toModelEntry(ungraded).grades).toEqual({ global: null, provider: null });
  });

  it("carries a power with thinking off through, where the row has one", () => {
    const thinks = { levels: ["off", "high"], native: "off", default: "high" };
    install(
      providerFile({
        models: [chatRow("graded", { recommended: true, effort: thinks, grades: { power: 6, speed: 7, powerOff: 4 } })],
      }),
    );
    expect(curatedModelGrades(PROVIDER, "graded")).toEqual(
      onProvider({ power: 6, speed: 7, cost: 6, powerOff: 4, ...priced }),
    );
    const [graded] = curatedRowsForProvider(PROVIDER);
    expect(graded && toModelEntry(graded).grades).toEqual(
      onProvider({ power: 6, speed: 7, powerOff: 4, cost: 6, ...priced }),
    );
  });

  it("answers a model's grades by id and dated snapshot, and nothing for an unknown", () => {
    install(providerFile());
    expect(curatedModelGrades(PROVIDER, "graded")).toEqual(onProvider({ power: 6, speed: 7, cost: 6, ...priced }));
    expect(curatedModelGrades(PROVIDER, "graded-20260924")).toEqual(
      onProvider({ power: 6, speed: 7, cost: 6, ...priced }),
    );
    expect(curatedModelGrades(PROVIDER, "ungraded")).toEqual({ global: null, provider: null });
    expect(curatedModelGrades(PROVIDER, "no-such-model")).toBeUndefined();
    expect(curatedModelGrades("no-such-provider", "graded")).toBeUndefined();
  });

  it("computes the cost from the price in hand, not from the number a file carries", () => {
    // The strict schema refuses a stale cost grade, so this is the lenient path's promise:
    // the projection reads the price, whatever the file said.
    install(providerFile());
    const [graded] = curatedRowsForProvider(PROVIDER);
    expect(graded && toModelEntry({ ...graded, cost: price(10, 50, 1) }).grades?.provider?.cost).toBe(
      costGrade(price(10, 50, 1)),
    );
  });
});
