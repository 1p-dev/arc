import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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

const VERIFIED_OPUS_4_6_ROWS = [
  { provider: "anthropic", id: "claude-opus-4-6" },
  { provider: "anthropic-vertex", id: "claude-opus-4-6" },
  { provider: "amazon-bedrock", id: "global.anthropic.claude-opus-4-6-v1" },
  { provider: "openrouter", id: "anthropic/claude-opus-4.6" },
  { provider: "vercel-ai-gateway", id: "anthropic/claude-opus-4.6" },
  { provider: "venice", id: "claude-opus-4-6" },
  { provider: "opencode", id: "claude-opus-4-6" },
] as const;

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

  it("drops manualOnly Opus 4.6 rows before MANUAL_ONLY_MIN_RUNTIME and keeps them on 4.0.45+", () => {
    const dir = catalogueSourceDir();
    for (const { provider, id } of VERIFIED_OPUS_4_6_ROWS) {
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

describe("Claude Opus 4.6 manual selection and unchanged automatic routing", () => {
  it("keeps all seven Opus 4.6 rows manually selectable with truthful capabilities", () => {
    for (const { provider, id } of VERIFIED_OPUS_4_6_ROWS) {
      expect(isCuratedModel(provider, id), `${provider}/${id}`).toBe(true);
      expect(curatedSuccessor(provider, id), `${provider}/${id}`).toBeUndefined();
      const row = curatedRowsForProvider(provider).find((m) => m.id === id);
      expect(row?.manualOnly, `${provider}/${id}`).toBe(true);
      expect(row?.minRuntimeVersion, `${provider}/${id}`).toBe(MANUAL_ONLY_MIN_RUNTIME);
      expect(row?.capabilities, `${provider}/${id}`).toEqual({
        agentic: "native",
        coding: "native",
        reasoning: "native",
      });
      expect(toModelEntry(row!).manualOnly, `${provider}/${id}`).toBe(true);
    }

    // Short spelling restores to Opus 4.6 on Anthropic; unrelated Opus IDs and retired Copilot stay superseded.
    expect(curatedCanonicalModelId("anthropic", "opus-4.6")).toBe("claude-opus-4-6");
    expect(curatedSuccessor("anthropic", "opus-4.6")).toBeUndefined();
    expect(isCuratedManualOnly("anthropic", "claude-opus-4-6")).toBe(true);
    expect(isCuratedManualOnly("anthropic", "opus-4.6")).toBe(true);
    expect(isCuratedManualOnly("anthropic", "OPUS-4.6")).toBe(true);
    expect(isCuratedManualOnly("anthropic", "claude-opus-5-5")).toBe(false);
    for (const oldId of ["claude-opus-4-5", "claude-opus-4-7", "claude-opus-4-8", "claude-opus-5", "opus-4.5"]) {
      expect(curatedSuccessor("anthropic", oldId), oldId).toBe("claude-opus-5-5");
    }
    expect(isCuratedModel("github-copilot", "claude-opus-4.6")).toBe(false);
    expect(curatedSuccessor("github-copilot", "claude-opus-4.6")).toBe("claude-opus-5.5");
  });

  it("returns null from recommendedModelForProvider when a provider has only manualOnly rows", () => {
    const base = currentCatalogue();
    replaceCatalogue({
      ...base,
      providers: base.providers.map((provider) =>
        provider.id === "anthropic"
          ? { ...provider, models: provider.models.filter((row) => row.manualOnly === true) }
          : provider,
      ),
    });
    expect(recommendedModelForProvider("anthropic")).toBeNull();
  });

  it("leaves Auto candidates, role chains, need picks, media chains and defaults byte-for-byte unchanged", () => {
    const providers = VERIFIED_OPUS_4_6_ROWS.map((r) => r.provider);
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
      cheapPlan: curatedPicksForNeed("cheap", { providers, servedOnPlan: new Set(["anthropic"]) }),
      fastApi: curatedPicksForNeed("fast", { providers }),
      fastPlan: curatedPicksForNeed("fast", { providers, servedOnPlan: new Set(["anthropic"]) }),
      mediaImage: curatedMediaFallbackChain("image"),
      mediaDoc: curatedMediaFallbackChain("document"),
      imageGen: curatedImageGenerationChain(),
      judgement: curatedJudgementChain(),
      judgementFallback: curatedJudgementFallbackChain(),
      recommended: providers.map((p) => recommendedModelForProvider(p)),
    });

    const withOpus46 = snapshot();
    const opus46Refs = new Set(VERIFIED_OPUS_4_6_ROWS.map((r) => `${r.provider}/${r.id}`));
    for (const ref of opus46Refs) {
      expect(withOpus46.autoRows.flat()).not.toContain(ref);
      expect(withOpus46.roles.coding).not.toContain(ref);
      expect(withOpus46.roles.reasoning).not.toContain(ref);
      expect(withOpus46.cheapApi.map((p) => `${p.provider}/${p.id}`)).not.toContain(ref);
      expect(withOpus46.fastApi.map((p) => `${p.provider}/${p.id}`)).not.toContain(ref);
      expect(withOpus46.mediaImage).not.toContain(ref);
      expect(withOpus46.mediaDoc).not.toContain(ref);
    }
    expect(withOpus46.autoChoices.map((c) => c.key)).not.toContain("claude-opus-4.6");

    replaceCatalogue(snapshotWithoutManualOnly(currentCatalogue()));
    const withoutManualOnly = snapshot();
    expect(withOpus46).toEqual(withoutManualOnly);
  });
});
