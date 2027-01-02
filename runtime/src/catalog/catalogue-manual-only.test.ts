import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { realCatalogue, type ModelHandle } from "../../test/helpers/models.js";
import { autoModelChoices } from "../agents/auto-model/candidates.js";
import {
  MANUAL_ONLY_MIN_RUNTIME,
  MODEL_ROLES,
  parseJsonc,
  readProviderFile,
  resolveCatalogueInheritance,
} from "./catalogue-format.js";
import {
  bundledCatalogue,
  catalogueSourceDir,
  currentCatalogue,
  replaceCatalogue,
  type CatalogueSnapshot,
} from "./catalogue-holder.js";
import {
  curatedAutoModelRows,
  curatedCanonicalModelId,
  curatedImageGenerationChain,
  curatedJudgementChain,
  curatedJudgementFallbackChain,
  curatedMediaFallbackChain,
  curatedModelsForRole,
  curatedPicksForNeed,
  curatedRowsForProvider,
  curatedSuccessor,
  isCuratedManualOnly,
  isCuratedModel,
  recommendedModelForProvider,
  toModelEntry,
} from "./curated-models.js";

/** The shipped manualOnly rows, found by what they are rather than by name. */
function manualOnlyRows(): ModelHandle[] {
  const rows = realCatalogue.all().filter((model) => model.row.manualOnly === true);
  expect(rows.length, "the real catalogue ships no manualOnly row").toBeGreaterThan(0);
  return rows;
}

/** Claude Opus 4.6's ids on the seven providers that served it until catalogue revision 236 retired it. */
const RETIRED_OPUS_4_6_IDS = [
  { provider: "anthropic", id: "claude-opus-4-6" },
  { provider: "anthropic", id: "opus-4.6" },
  { provider: "anthropic-vertex", id: "claude-opus-4-6" },
  { provider: "amazon-bedrock", id: "global.anthropic.claude-opus-4-6-v1" },
  { provider: "openrouter", id: "anthropic/claude-opus-4.6" },
  { provider: "vercel-ai-gateway", id: "anthropic/claude-opus-4.6" },
  { provider: "venice", id: "claude-opus-4-6" },
  { provider: "opencode", id: "claude-opus-4-6" },
] as const;

function familyRow(provider: string, family: string): ModelHandle {
  return realCatalogue.where(
    `the ${family} row on ${provider}`,
    (row) => row.provider === provider && row.family === family,
  );
}

afterEach(() => {
  replaceCatalogue(bundledCatalogue());
});

function baseProviderDoc(extraRow: Record<string, unknown>) {
  return {
    provider: "acme",
    billing: { perToken: true, plan: false },
    speedSource: { basis: "estimate", note: "fixture" },
    models: [
      {
        id: "acme-flagship",
        name: "Acme Flagship",
        recommended: true,
        api: "openai-completions",
        reasoning: true,
        input: ["text"],
        contextWindow: 128000,
        maxTokens: 16384,
        cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 },
        grades: { power: 8, speed: 5 },
        tokenizerFamily: "acme",
        capabilities: { agentic: "native", coding: "native", reasoning: "native" },
        effort: { levels: ["low", "medium", "high"], native: "medium", default: "medium" },
      },
      {
        id: "acme-legacy",
        name: "Acme Legacy",
        api: "openai-completions",
        reasoning: true,
        input: ["text"],
        contextWindow: 128000,
        maxTokens: 16384,
        cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 0 },
        grades: { power: 6, speed: 3, speedBasis: "estimate" },
        tokenizerFamily: "acme-old",
        capabilities: { agentic: "native", coding: "native", reasoning: "native" },
        effort: { levels: ["low", "medium", "high"], native: "medium", default: "medium" },
        ...extraRow,
      },
    ],
    superseded: {},
    removed: [],
    disabled: [],
  };
}

function snapshotWithoutManualOnly(base: CatalogueSnapshot): CatalogueSnapshot {
  return {
    ...base,
    providers: base.providers.map((provider) => ({
      ...provider,
      models: provider.models.filter((row) => row.manualOnly !== true),
    })),
  };
}

describe("catalogue manualOnly schema and runtime gating", () => {
  it("refuses manualOnly combined with recommended, or gated below MANUAL_ONLY_MIN_RUNTIME", () => {
    const missingGate = readProviderFile(baseProviderDoc({ manualOnly: true }), { provider: "acme" });
    expect(missingGate.ok).toBe(false);
    if (!missingGate.ok) {
      expect(missingGate.errors.join("\n")).toContain(`manualOnly needs minRuntimeVersion ${MANUAL_ONLY_MIN_RUNTIME}`);
    }

    const reservedHotfixFloor = readProviderFile(baseProviderDoc({ manualOnly: true, minRuntimeVersion: "4.0.44" }), {
      provider: "acme",
    });
    expect(reservedHotfixFloor.ok).toBe(false);

    const recommendedConflict = readProviderFile(
      {
        ...baseProviderDoc({}),
        models: [
          {
            ...baseProviderDoc({}).models[0],
            manualOnly: true,
            minRuntimeVersion: MANUAL_ONLY_MIN_RUNTIME,
          },
        ],
      },
      { provider: "acme" },
    );
    expect(recommendedConflict.ok).toBe(false);
    if (!recommendedConflict.ok) {
      expect(recommendedConflict.errors.join("\n")).toContain("cannot be both recommended and manualOnly");
    }

    const valid = readProviderFile(baseProviderDoc({ manualOnly: true, minRuntimeVersion: MANUAL_ONLY_MIN_RUNTIME }), {
      provider: "acme",
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.value.models.find((m) => m.id === "acme-legacy")?.manualOnly).toBe(true);
    }
  });

  it("drops the shipped manualOnly rows before MANUAL_ONLY_MIN_RUNTIME and keeps them on 4.0.45+", () => {
    const dir = catalogueSourceDir();
    for (const { provider, id } of manualOnlyRows()) {
      const raw = parseJsonc(fs.readFileSync(path.join(dir, `${provider}.jsonc`), "utf8"));
      for (const olderVersion of ["4.0.43", "4.0.44"]) {
        const readOlder = readProviderFile(raw, { provider, runtimeVersion: olderVersion, lenient: true });
        expect(readOlder.ok, `${provider}@${olderVersion}`).toBe(true);
        if (readOlder.ok) {
          expect(
            readOlder.value.models.some((row) => row.id === id),
            `${provider}/${id}@${olderVersion}`,
          ).toBe(false);
        }
      }
      const readSupported = readProviderFile(raw, {
        provider,
        runtimeVersion: MANUAL_ONLY_MIN_RUNTIME,
        lenient: true,
      });
      expect(readSupported.ok, `${provider}@${MANUAL_ONLY_MIN_RUNTIME}`).toBe(true);
      if (readSupported.ok) {
        const row = readSupported.value.models.find((m) => m.id === id);
        expect(row?.manualOnly, `${provider}/${id}`).toBe(true);
      }
    }
  });

  it("propagates manualOnly across inheritsFrom and enforces 4.0.45+ and non-recommended on the child", () => {
    const maker = readProviderFile(baseProviderDoc({ manualOnly: true, minRuntimeVersion: MANUAL_ONLY_MIN_RUNTIME }), {
      provider: "acme",
    });
    expect(maker.ok).toBe(true);
    if (!maker.ok) {
      return;
    }
    const routerDoc = (legacyOverrides: Record<string, unknown>) => ({
      provider: "router-one",
      billing: { perToken: true, plan: false },
      speedSource: { basis: "borrowed", note: "fixture" },
      models: [
        {
          id: "acme-flagship",
          name: "Acme Flagship",
          recommended: true,
          api: "openai-completions",
          reasoning: true,
          input: ["text"],
          contextWindow: 128000,
          maxTokens: 16384,
          cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 },
          grades: { power: 8, speed: 5 },
          tokenizerFamily: "router-one",
          capabilities: { agentic: "native" },
          effort: { levels: ["low", "medium", "high"], native: "medium", default: "medium" },
        },
        {
          id: "acme-legacy",
          name: "Acme Legacy via Router",
          inheritsFrom: "acme/acme-legacy",
          minRuntimeVersion: MANUAL_ONLY_MIN_RUNTIME,
          ...legacyOverrides,
        },
      ],
      superseded: {},
      removed: [],
      disabled: [],
    });

    const childTooOld = readProviderFile(routerDoc({ minRuntimeVersion: "4.0.44" }), { provider: "router-one" });
    expect(childTooOld.ok).toBe(false);

    const childValid = readProviderFile(routerDoc({}), { provider: "router-one" });
    expect(childValid.ok).toBe(true);
    if (!childValid.ok) {
      return;
    }
    const goodInherited = resolveCatalogueInheritance([maker.value, childValid.value]);
    expect(goodInherited.ok).toBe(true);
    if (goodInherited.ok) {
      expect(goodInherited.value[1]?.models.find((m) => m.id === "acme-legacy")?.manualOnly).toBe(true);
    }

    const childRecommended = {
      ...childValid.value,
      models: childValid.value.models.map((row) =>
        row.id === "acme-legacy" ? { ...row, recommended: true } : { ...row, recommended: false },
      ),
    };
    const badRecommended = resolveCatalogueInheritance([maker.value, childRecommended]);
    expect(badRecommended.ok).toBe(false);
    if (!badRecommended.ok) {
      expect(badRecommended.errors.join("\n")).toContain("cannot be both recommended and manualOnly");
    }
  });
});

describe("manualOnly rows: manual selection and unchanged automatic routing", () => {
  it("keeps every shipped manualOnly row manually selectable", () => {
    for (const { provider, id, row } of manualOnlyRows()) {
      expect(isCuratedModel(provider, id), `${provider}/${id}`).toBe(true);
      expect(curatedSuccessor(provider, id), `${provider}/${id}`).toBeUndefined();
      expect(row.recommended, `${provider}/${id}`).not.toBe(true);
      expect(row.minRuntimeVersion, `${provider}/${id}`).toBe(MANUAL_ONLY_MIN_RUNTIME);
      expect(isCuratedManualOnly(provider, id), `${provider}/${id}`).toBe(true);
      expect(isCuratedManualOnly(provider, id.toUpperCase()), `${provider}/${id} upper case`).toBe(true);
      expect(toModelEntry(row).manualOnly, `${provider}/${id}`).toBe(true);
      expect(isCuratedManualOnly(provider, recommendedModelForProvider(provider)!), `${provider} default`).toBe(false);
    }
  });

  it("retires Claude Opus 4.6 on all seven providers to current Opus, and Claude 3.5 Haiku to Haiku 5.5", () => {
    for (const { provider, id } of RETIRED_OPUS_4_6_IDS) {
      const successor = familyRow(provider, provider === "anthropic" ? "claude-opus-5.6" : "claude-opus-5.5");
      expect(isCuratedModel(provider, id), `${provider}/${id}`).toBe(false);
      expect(isCuratedManualOnly(provider, id), `${provider}/${id}`).toBe(false);
      expect(curatedSuccessor(provider, id), `${provider}/${id}`).toBe(successor.id);
    }
    expect(curatedCanonicalModelId("anthropic", "opus-4.6")).toBe("opus-4.6");
    const haiku = familyRow("anthropic", "claude-haiku-5.5");
    for (const id of ["claude-3-5-haiku", "claude-3-5-haiku-20241022", "claude-3-5-haiku-latest"]) {
      expect(isCuratedModel("anthropic", id), id).toBe(false);
      expect(curatedSuccessor("anthropic", id), id).toBe(haiku.id);
    }
    expect(curatedSuccessor("anthropic-vertex", "claude-3-5-haiku@20241022")).toBe(
      familyRow("anthropic-vertex", "claude-haiku-5.5").id,
    );
    // Older Opus ids move to Opus 5.6 on Anthropic; retired Copilot Opus 4.6 stays superseded to Opus 5.5.
    const opus56 = familyRow("anthropic", "claude-opus-5.6");
    for (const oldId of [
      "claude-opus-4-5",
      "claude-opus-4-7",
      "claude-opus-4-8",
      "claude-opus-5",
      "claude-opus-5-5",
      "opus-4.5",
    ]) {
      expect(curatedSuccessor("anthropic", oldId), oldId).toBe(opus56.id);
    }
    expect(isCuratedModel("github-copilot", "claude-opus-4.6")).toBe(false);
    expect(curatedSuccessor("github-copilot", "claude-opus-4.6")).toBe(
      familyRow("github-copilot", "claude-opus-5.5").id,
    );
    // Older Sonnet ids move directly to Sonnet 5.6 on Anthropic; other providers keep their Sonnet 5.5 rows.
    const sonnet56 = familyRow("anthropic", "claude-sonnet-5.6");
    expect(isCuratedModel("anthropic", "claude-sonnet-5-5")).toBe(false);
    for (const oldId of [
      "claude-sonnet-4",
      "claude-sonnet-4-5",
      "claude-sonnet-4-6",
      "claude-sonnet-5",
      "claude-sonnet-5-5",
      "sonnet-4.5",
    ]) {
      expect(curatedSuccessor("anthropic", oldId), oldId).toBe(sonnet56.id);
    }
    expect(isCuratedModel("anthropic-vertex", "claude-sonnet-5-5")).toBe(true);
    expect(isCuratedModel("player-one-provider", "claude-sonnet-5-5")).toBe(true);
  });

  it("returns null from recommendedModelForProvider when a provider has only manualOnly rows", () => {
    const [{ provider: manualProvider }] = manualOnlyRows();
    const base = currentCatalogue();
    replaceCatalogue({
      ...base,
      providers: base.providers.map((provider) =>
        provider.id === manualProvider
          ? { ...provider, models: provider.models.filter((row) => row.manualOnly === true) }
          : provider,
      ),
    });
    expect(curatedRowsForProvider(manualProvider).length).toBeGreaterThan(0);
    expect(recommendedModelForProvider(manualProvider)).toBeNull();
  });

  it("leaves Auto candidates, role chains, need picks, media chains and defaults byte-for-byte unchanged", () => {
    const manualRows = manualOnlyRows();
    const providers = [...new Set(manualRows.map((r) => r.provider))];
    const snapshot = () => ({
      autoRows: providers.map((p) => curatedAutoModelRows(p).map((r) => `${r.provider}/${r.id}`)),
      autoChoices: autoModelChoices({
        providers,
        ignored: new Set(),
        kindOf: () => "api",
      }).map((choice) => ({
        key: choice.key,
        rows: choice.rows.map((r) => `${r.provider}/${r.id}`),
      })),
      roles: Object.fromEntries(MODEL_ROLES.map((role) => [role, curatedModelsForRole(role)])),
      cheapApi: curatedPicksForNeed("cheap", { providers }),
      cheapPlan: curatedPicksForNeed("cheap", { providers, servedOnPlan: new Set(providers) }),
      fastApi: curatedPicksForNeed("fast", { providers }),
      fastPlan: curatedPicksForNeed("fast", { providers, servedOnPlan: new Set(providers) }),
      mediaImage: curatedMediaFallbackChain("image"),
      mediaDoc: curatedMediaFallbackChain("document"),
      imageGen: curatedImageGenerationChain(),
      judgement: curatedJudgementChain(),
      judgementFallback: curatedJudgementFallbackChain(),
      recommended: providers.map((p) => recommendedModelForProvider(p)),
    });

    const withManualOnly = snapshot();
    for (const { ref } of manualRows) {
      expect(withManualOnly.autoRows.flat()).not.toContain(ref);
      expect(withManualOnly.roles.coding).not.toContain(ref);
      expect(withManualOnly.roles.reasoning).not.toContain(ref);
      expect(withManualOnly.cheapApi.map((p) => `${p.provider}/${p.id}`)).not.toContain(ref);
      expect(withManualOnly.fastApi.map((p) => `${p.provider}/${p.id}`)).not.toContain(ref);
      expect(withManualOnly.mediaImage).not.toContain(ref);
      expect(withManualOnly.mediaDoc).not.toContain(ref);
    }
    // A choice is keyed by family, and a family may also have rows Auto may use:
    // then its key stays, and only the manualOnly row must be missing from it.
    const autoFamilies = new Set(providers.flatMap((p) => curatedAutoModelRows(p).map((r) => r.family)));
    for (const { ref, row } of manualRows) {
      expect(withManualOnly.autoChoices.flatMap((c) => c.rows)).not.toContain(ref);
      if (!autoFamilies.has(row.family)) {
        expect(withManualOnly.autoChoices.map((c) => c.key)).not.toContain(row.family);
      }
    }

    replaceCatalogue(snapshotWithoutManualOnly(currentCatalogue()));
    const withoutManualOnly = snapshot();
    expect(withManualOnly).toEqual(withoutManualOnly);
  });
});
