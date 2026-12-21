import { describe, expect, it } from "vitest";
import {
  checkCatalogueRules,
  readProviderFile,
  resolveCatalogueInheritance,
  type CatalogueRow,
  type ProviderFile,
} from "./catalogue-format.js";
import { catalogueSourceDir, readCatalogueSources } from "./catalogue-holder.js";
import { RUNTIME_CATALOGUE_CAPABILITIES } from "./runtime-capabilities.js";

// The shipped catalogue's own source files, so the claims move between real rows: the Anthropic row that carries
// `recommended`, the `opus` alias and the Claude harness names today, and a newer row of the same tier that claims them
// in a `defaultFrom` block. Player One Provider's rows inherit from Anthropic's, which is what the inheritance case needs.
const CAPABILITY = "test-capability";
const { files } = readCatalogueSources(catalogueSourceDir());

function rawFile(provider: string): Record<string, unknown> & { models: Array<Record<string, unknown>> } {
  return structuredClone(files.get(provider)) as Record<string, unknown> & { models: Array<Record<string, unknown>> };
}

/** The Anthropic file with a block on a non-recommended row that claims the recommended row's tier. */
function anthropicWithBlock(block: Record<string, unknown> = {}) {
  const raw = rawFile("anthropic");
  const holder = raw.models.find((row) => row.recommended === true);
  const claimant = raw.models.find((row) => row !== holder && row.manualOnly !== true && row.alias === undefined);
  if (!holder || !claimant || typeof holder.alias !== "string") {
    throw new Error("the shipped Anthropic file no longer has a recommended row with an alias and a second row");
  }
  claimant.defaultFrom = {
    requires: CAPABILITY,
    recommended: true,
    alias: holder.alias,
    ...(holder.harnessNames ? { harnessNames: holder.harnessNames } : {}),
    ...block,
  };
  return { raw, holderId: holder.id as string, claimantId: claimant.id as string, alias: holder.alias };
}

function row(file: ProviderFile, id: string): CatalogueRow {
  const found = file.models.find((candidate) => candidate.id === id);
  if (!found) {
    throw new Error(`no row ${id}`);
  }
  return found;
}

function read(raw: unknown, options: { capabilities?: ReadonlySet<string>; lenient?: boolean } = {}) {
  return readProviderFile(raw, { provider: "anthropic", ...options });
}

describe("defaultFrom: claims that follow a build capability", () => {
  it("names what this build can do, so a block that asks for anything else does not apply", () => {
    expect([...RUNTIME_CATALOGUE_CAPABILITIES]).toEqual(["default-model-fallback"]);
  });

  it("a build without the name reads the file exactly as it would without the block", () => {
    const { raw, holderId, claimantId } = anthropicWithBlock();
    const plain = rawFile("anthropic");
    for (const lenient of [false, true]) {
      const withBlock = read(raw, { capabilities: new Set(["another-capability"]), lenient });
      const without = read(plain, { capabilities: new Set(), lenient });
      expect(withBlock.ok, JSON.stringify(withBlock)).toBe(true);
      expect(without.ok).toBe(true);
      if (withBlock.ok && without.ok) {
        expect(withBlock.value.models).toEqual(without.value.models);
        expect(row(withBlock.value, holderId).recommended).toBe(true);
        expect(row(withBlock.value, claimantId).defaultFrom).toBeUndefined();
      }
    }
  });

  it("a build with the name moves recommended, the alias and the harness names to the claiming row", () => {
    const { raw, holderId, claimantId, alias } = anthropicWithBlock();
    const holderHarness = rawFile("anthropic").models.find((candidate) => candidate.id === holderId)?.harnessNames;
    const result = read(raw, { capabilities: new Set([CAPABILITY]), lenient: true });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) {
      return;
    }
    const claimant = row(result.value, claimantId);
    const holder = row(result.value, holderId);
    expect(claimant.recommended).toBe(true);
    expect(claimant.alias).toBe(alias);
    expect(claimant.defaultFrom).toBeUndefined();
    expect(holder.recommended).toBeUndefined();
    expect(holder.alias).toBeUndefined();
    if (holderHarness) {
      expect(claimant.harnessNames).toMatchObject(holderHarness);
      expect(holder.harnessNames).toBeUndefined();
    }
    expect(result.value.models.filter((candidate) => candidate.recommended === true)).toHaveLength(1);
  });

  it("the publish gate (no capabilities) keeps the block and accepts a file valid both ways", () => {
    const { raw, claimantId } = anthropicWithBlock();
    const result = read(raw);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (result.ok) {
      expect(row(result.value, claimantId).defaultFrom?.requires).toBe(CAPABILITY);
    }
  });

  it("the publish gate refuses two blocks that claim recommended for one provider", () => {
    const { raw, claimantId, holderId } = anthropicWithBlock();
    const second = raw.models.find((candidate) => candidate.id !== claimantId && candidate.id !== holderId);
    if (!second) {
      throw new Error("the shipped Anthropic file has fewer than three rows");
    }
    second.defaultFrom = { requires: CAPABILITY, recommended: true };
    const result = read(raw);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.join("\n")).toMatch(/recommended is claimed by the defaultFrom blocks of both/);
    }
  });

  it("the publish gate refuses a block on a row gated by runtime version", () => {
    const { raw, claimantId } = anthropicWithBlock();
    const claimant = raw.models.find((candidate) => candidate.id === claimantId);
    if (claimant) {
      claimant.minRuntimeVersion = "4.0.45";
    }
    const result = read(raw);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.join("\n")).toMatch(/cannot carry defaultFrom/);
    }
  });

  it("the publish gate refuses a block alias that another provider's row already holds", () => {
    const anthropic = anthropicWithBlock({ alias: "taken-alias" });
    const otherProvider = "openai";
    const other = rawFile(otherProvider as string);
    const otherRow = other.models.find((candidate) => candidate.alias === undefined);
    if (!otherRow) {
      throw new Error(`no row without an alias on ${otherProvider}`);
    }
    otherRow.alias = "taken-alias";
    const a = read(anthropic.raw);
    const b = readProviderFile(other, { provider: otherProvider as string });
    expect(a.ok && b.ok, JSON.stringify([a, b])).toBe(true);
    if (a.ok && b.ok) {
      const errors = checkCatalogueRules([a.value, b.value]);
      expect(errors.join("\n")).toMatch(/with every defaultFrom applied: the alias "taken-alias" is on both/);
    }
  });

  it("a malformed block on a lenient read is set aside, never the row or the file", () => {
    const { raw, claimantId } = anthropicWithBlock({ requires: "Not A Name" });
    const result = read(raw, { capabilities: new Set([CAPABILITY]), lenient: true });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (result.ok) {
      expect(row(result.value, claimantId).defaultFrom).toBeUndefined();
      expect(result.ignored.join("\n")).toMatch(/defaultFrom set aside/);
    }
  });

  it("a block this build names but cannot honour is set aside, and the file still reads", () => {
    // Recommended on a row gated by runtime version breaks a provider rule once applied; a hosted file that
    // somehow carries it must not cost the build its catalogue.
    const { raw, claimantId, holderId } = anthropicWithBlock();
    const claimant = raw.models.find((candidate) => candidate.id === claimantId);
    if (claimant) {
      claimant.minRuntimeVersion = "4.0.45";
    }
    const result = readProviderFile(raw, {
      provider: "anthropic",
      runtimeVersion: "4.0.99",
      lenient: true,
      capabilities: new Set([CAPABILITY]),
    });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (result.ok) {
      expect(row(result.value, holderId).recommended).toBe(true);
      expect(result.ignored.join("\n")).toMatch(/defaultFrom set aside/);
    }
  });

  it("a row that inherits from the claiming row inherits neither the block nor its claims", () => {
    const { raw, claimantId } = anthropicWithBlock();
    const p1p = rawFile("player-one-provider");
    // Only its Claude rows, so the rows it inherits from are all in the two files read here.
    p1p.models = p1p.models.filter((candidate) => String(candidate.inheritsFrom).startsWith("anthropic/"));
    const child = structuredClone(p1p.models[0]);
    child.id = "inheriting-test-row";
    child.name = "Inheriting test row";
    child.inheritsFrom = `anthropic/${claimantId}`;
    delete child.recommended;
    p1p.models.push(child);
    for (const capabilities of [undefined, new Set([CAPABILITY])]) {
      const anthropic = read(raw, capabilities ? { capabilities } : {});
      const provider = readProviderFile(p1p, {
        provider: "player-one-provider",
        ...(capabilities ? { capabilities } : {}),
      });
      expect(anthropic.ok && provider.ok, JSON.stringify([anthropic, provider])).toBe(true);
      if (!anthropic.ok || !provider.ok) {
        return;
      }
      const resolved = resolveCatalogueInheritance([anthropic.value, provider.value]);
      expect(resolved.ok, JSON.stringify(resolved)).toBe(true);
      if (resolved.ok) {
        const inherited = row(resolved.value[1] as ProviderFile, "inheriting-test-row");
        expect(inherited.defaultFrom).toBeUndefined();
        expect(inherited.recommended).toBeUndefined();
        expect(inherited.alias).toBeUndefined();
        expect(inherited.harnessNames).toBeUndefined();
      }
    }
  });
});
