import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildPublishedCatalogue,
  canonicalJson,
  compileRemovedPattern,
  parseJsonc,
  publishedProviderFileName,
  readIndexSource,
  readProviderFile,
  readPublishedIndex,
  runtimeSatisfiesMinimum,
  sha256Hex,
} from "./catalogue-format.js";
import { bundledCatalogue, bundledCatalogueDir, readCatalogueSources } from "./catalogue-holder.js";

// Synthetic rows only: this suite pins the FORMAT, so it must not move when a
// real model is added or retired.
const chatRow = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: `Fixture ${id}`,
  api: "openai-completions",
  reasoning: false,
  input: ["text"],
  contextWindow: 128_000,
  maxTokens: 8_192, // secret-scan-ok: model output limit
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  tokenizerFamily: "fixture-provider",
  capabilities: { agentic: "native", vision: "unsupported" },
  effort: { levels: ["off"], native: "off", default: "off" },
  ...extra,
});

const providerFile = (overrides: Record<string, unknown> = {}) => ({
  provider: "fixture-provider",
  models: [chatRow("fixture-flagship", { recommended: true }), chatRow("fixture-small")],
  superseded: { "fixture-old": "fixture-flagship" },
  removed: [{ idPattern: "fixture-gone", flags: "i" }],
  disabled: [],
  ...overrides,
});

const read = (raw: unknown, runtimeVersion?: string) =>
  readProviderFile(raw, { provider: "fixture-provider", runtimeVersion });

const errorsOf = (raw: unknown, runtimeVersion?: string) => {
  const result = read(raw, runtimeVersion);
  return result.ok ? [] : result.errors;
};

describe("the bundled catalogue", () => {
  it("validates, names a provider file for every index entry, and loads", () => {
    const { index, files } = readCatalogueSources(bundledCatalogueDir());
    expect(index.providers.length).toBeGreaterThan(0);
    for (const provider of index.providers) {
      const result = readProviderFile(files.get(provider), { provider });
      expect(result.ok ? [] : result.errors, provider).toEqual([]);
    }
    expect(bundledCatalogue().providers.map((provider) => provider.id)).toEqual(index.providers);
  });

  it("hashes each provider file over its canonical published bytes", () => {
    const dir = bundledCatalogueDir();
    const snapshot = bundledCatalogue();
    for (const provider of snapshot.providers) {
      const bytes = canonicalJson(parseJsonc(fs.readFileSync(path.join(dir, `${provider.id}.jsonc`), "utf8")));
      expect(provider.sha256, provider.id).toBe(sha256Hex(bytes));
    }
    expect(readPublishedIndex(JSON.parse(snapshot.indexBytes))).toMatchObject({ ok: true });
  });
});

describe("the strict schema", () => {
  it("accepts a well-formed provider file", () => {
    expect(errorsOf(providerFile())).toEqual([]);
  });

  it("refuses a field the runtime does not know, on a row and on the file", () => {
    expect(errorsOf(providerFile({ models: [chatRow("a", { recommended: true, surprise: 1 })] }))).toEqual([
      'fixture-provider.models[0] (a): unknown field "surprise"',
    ]);
    expect(errorsOf({ ...providerFile(), baseUrl: "https://example.invalid" })).toEqual([
      'fixture-provider: unknown field "baseUrl"',
    ]);
  });

  it("requires every fact a row used to take from a code default", () => {
    for (const field of ["tokenizerFamily", "capabilities", "effort", "reasoning", "input"]) {
      const row: Record<string, unknown> = chatRow("a", { recommended: true });
      delete row[field];
      expect(errorsOf(providerFile({ models: [row] })).join("\n"), field).toContain(`missing "${field}"`);
    }
    const noAgentic = chatRow("a", { recommended: true, capabilities: { coding: "native" } });
    expect(errorsOf(providerFile({ models: [noAgentic] })).join("\n")).toContain('missing "agentic"');
  });

  it("refuses what only code may derive: the fast toggle and supportsTools", () => {
    const fastToggle = chatRow("a", {
      recommended: true,
      effort: { levels: ["off"], native: "off", default: "off", toggles: { fast: true } },
    });
    expect(errorsOf(providerFile({ models: [fastToggle] })).join("\n")).toContain("toggles.fast is derived");
    const tools = chatRow("a", { recommended: true, compat: { supportsTools: false } });
    expect(errorsOf(providerFile({ models: [tools] })).join("\n")).toContain('unknown field "supportsTools"');
  });

  it("refuses a dispatchable row with no price, and an effort default outside its levels", () => {
    const { cost: _cost, ...noCost } = chatRow("a", { recommended: true });
    expect(errorsOf(providerFile({ models: [noCost] })).join("\n")).toContain("has an api but no cost");
    const badDefault = chatRow("a", { recommended: true, effort: { levels: ["off"], native: "off", default: "max" } });
    expect(errorsOf(providerFile({ models: [badDefault] })).join("\n")).toContain("is not one of its levels");
  });

  it("holds the provider rules: one default, one-step successors on current rows", () => {
    expect(errorsOf(providerFile({ models: [chatRow("a"), chatRow("b")], superseded: {} }))).toEqual([
      "fixture-provider must have exactly one recommended row, has 0",
    ]);
    expect(errorsOf(providerFile({ superseded: { "fixture-old": "fixture-missing" } })).join("\n")).toContain(
      "is not a current fixture-provider row",
    );
    expect(
      errorsOf(
        providerFile({ superseded: { "fixture-older": "fixture-old", "fixture-old": "fixture-flagship" } }),
      ).join("\n"),
    ).toContain("takes two steps");
    expect(errorsOf(providerFile({ superseded: { "fixture-small": "fixture-flagship" } })).join("\n")).toContain(
      "is still a current row",
    );
    expect(errorsOf(providerFile({ disabled: [chatRow("fixture-small")] })).join("\n")).toContain("appears twice");
  });

  it("accepts each provider-level account field, and refuses one it does not know", () => {
    const account = {
      termsNote: "the plan's terms restrict it to interactive coding tools",
      billingNote: "usage past the quota is billed at list price from purchased credits",
      accountPlan: true,
    };
    for (const [field, value] of Object.entries(account)) {
      const result = read(providerFile({ account: { [field]: value } }));
      expect(result.ok ? [] : result.errors, field).toEqual([]);
      expect(result.ok && result.value.account, field).toEqual({ [field]: value });
    }
    const plain = read(providerFile());
    expect(plain.ok).toBe(true);
    expect(plain.ok ? Object.keys(plain.value) : []).not.toContain("account");
    expect(errorsOf(providerFile({ account: { ...account, discount: 0.5 } }))).toEqual([
      'fixture-provider.account: unknown field "discount"',
    ]);
    expect(errorsOf(providerFile({ account: { termsNote: "" } }))).toEqual([
      "fixture-provider.account.termsNote must be non-empty plain text",
    ]);
    expect(errorsOf(providerFile({ account: { accountPlan: "yes" } }))).toEqual([
      "fixture-provider.account.accountPlan must be true or false",
    ]);
    expect(errorsOf(providerFile({ account: {} }))).toEqual([
      "fixture-provider.account is empty; leave it out instead",
    ]);
  });

  it("refuses a stateful regex flag on a removed entry", () => {
    expect(errorsOf(providerFile({ removed: [{ idPattern: "x", flags: "g" }] })).join("\n")).toContain(
      "flags may only hold",
    );
  });
});

describe("minRuntimeVersion", () => {
  // A row that needs a newer runtime, carrying a field this runtime does not know.
  const future = chatRow("fixture-future", { minRuntimeVersion: "9.0.0", futureField: { x: 1 } });

  it("drops a row an older runtime is too old for BEFORE validating it", () => {
    const result = read(
      providerFile({ models: [chatRow("fixture-flagship", { recommended: true }), future] }),
      "0.3.1",
    );
    expect(result.ok).toBe(true);
    expect(result.ok && result.value.models.map((row) => row.id)).toEqual(["fixture-flagship"]);
  });

  it("validates the row strictly once the runtime is new enough", () => {
    const errors = errorsOf(
      providerFile({ models: [chatRow("fixture-flagship", { recommended: true }), future] }),
      "9.1.0",
    );
    expect(errors.join("\n")).toContain('unknown field "futureField"');
  });

  it("keeps every row on a development build and when no version is given (the gate)", () => {
    const gated = chatRow("fixture-gated", { minRuntimeVersion: "9.0.0" });
    const file = providerFile({ models: [chatRow("fixture-flagship", { recommended: true }), gated] });
    for (const version of ["0.0.0", "0.0.0-dev.20260924T0100Z+abc123", undefined]) {
      const result = read(file, version);
      expect(result.ok && result.value.models.map((row) => row.id), String(version)).toEqual([
        "fixture-flagship",
        "fixture-gated",
      ]);
    }
  });

  it("never lets a gated row be the default or a successor, so an older runtime's view stays whole", () => {
    const gatedDefault = chatRow("fixture-flagship", { recommended: true, minRuntimeVersion: "9.0.0" });
    expect(errorsOf(providerFile({ models: [gatedDefault, chatRow("fixture-small")] })).join("\n")).toContain(
      "cannot carry minRuntimeVersion",
    );
    const gatedSuccessor = chatRow("fixture-next", { minRuntimeVersion: "9.0.0" });
    const file = providerFile({
      models: [chatRow("fixture-flagship", { recommended: true }), gatedSuccessor],
      superseded: { "fixture-old": "fixture-next" },
    });
    expect(errorsOf(file).join("\n")).toContain("an older runtime would lose it");
  });

  it("compares release versions numerically", () => {
    expect(runtimeSatisfiesMinimum("0.3.220", "0.3.220")).toBe(true);
    expect(runtimeSatisfiesMinimum("0.3.221", "0.3.220")).toBe(true);
    expect(runtimeSatisfiesMinimum("0.3.99", "0.3.220")).toBe(false);
    expect(runtimeSatisfiesMinimum("v1.0.0", "0.9.9")).toBe(true);
    expect(runtimeSatisfiesMinimum("0.4.0-rc.1", "0.4.0")).toBe(true);
    expect(runtimeSatisfiesMinimum("0.0.0", "99.0.0")).toBe(true);
  });
});

describe("removed entries", () => {
  it("scope an entry to its provider, anchored at both ends", () => {
    const pattern = compileRemovedPattern("fixture-provider", { idPattern: "fixture-gone", flags: "i" });
    expect(pattern.test("fixture-provider/fixture-gone")).toBe(true);
    expect(pattern.test("FIXTURE-PROVIDER/FIXTURE-GONE")).toBe(true);
    expect(pattern.test("other-provider/fixture-gone")).toBe(false);
    expect(pattern.test("fixture-gone")).toBe(false);
    expect(pattern.test("fixture-provider/fixture-gone-mini")).toBe(false);
  });

  it("match the bare id and any provider when the entry says anyProvider", () => {
    const pattern = compileRemovedPattern("fixture-provider", { idPattern: "fixture-gone", anyProvider: true });
    expect(pattern.test("fixture-gone")).toBe(true);
    expect(pattern.test("other-provider/fixture-gone")).toBe(true);
    expect(pattern.test("fixture-gone-mini")).toBe(false);
  });
});

describe("the index", () => {
  const index = { schemaVersion: 1, revision: 3, news: null, providers: ["fixture-provider"] };

  it("refuses a schema version this runtime does not read", () => {
    expect(readIndexSource({ ...index, schemaVersion: 2 })).toMatchObject({ ok: false });
    expect(readIndexSource(index)).toMatchObject({ ok: true });
  });

  it("names each published provider file by its own hash", () => {
    const files = new Map<string, unknown>([["fixture-provider", providerFile()]]);
    const published = buildPublishedCatalogue(index, files);
    const [entry] = published.index.providers;
    expect(entry?.sha256).toBe(sha256Hex(canonicalJson(providerFile())));
    expect(entry?.url).toBe(publishedProviderFileName("fixture-provider", entry!.sha256));
    expect(entry?.url).toMatch(/^fixture-provider\.[0-9a-f]{16}\.json$/);
    expect(readPublishedIndex(JSON.parse(published.indexBytes))).toMatchObject({ ok: true });
    const tampered = { ...published.index, providers: [{ ...entry, url: "fixture-provider.0000000000000000.json" }] };
    expect(readPublishedIndex(tampered)).toMatchObject({ ok: false });
  });
});
