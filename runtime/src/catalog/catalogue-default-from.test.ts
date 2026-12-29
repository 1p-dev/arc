import { describe, expect, it } from "vitest";
import {
  applyDefaultFrom,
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
  const supersededTargets = new Set(Object.values((raw.superseded as Record<string, string> | undefined) ?? {}));
  const claimant = raw.models.find(
    (row) =>
      row !== holder &&
      row.manualOnly !== true &&
      row.alias === undefined &&
      row.minRuntimeVersion === undefined &&
      !supersededTargets.has(String(row.id)),
  );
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
    expect([...RUNTIME_CATALOGUE_CAPABILITIES]).toEqual([
      "default-model-fallback",
      "default-model-fallback-unpicked",
      "default-model-fallback-direct-calls",
      "harness-default-evidence",
      "claude-code-picker-unnamed",
      "claude-code-fable-name",
    ]);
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
    // What it took, and from which row, for a reader that must not start on the claimant until it is known to serve.
    expect(claimant.defaultFromTaken).toMatchObject({ requires: CAPABILITY, recommended: holderId, alias: holderId });
    expect(holder.defaultFromTaken).toBeUndefined();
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
    const second = raw.models.find(
      (candidate) =>
        candidate.id !== claimantId && candidate.id !== holderId && candidate.minRuntimeVersion === undefined,
    );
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
      expect(result.errors.join("\n")).toMatch(
        /carries minRuntimeVersion, so its defaultFrom can claim only harness names/,
      );
    }
  });

  // A runtime too old for a gated row drops it before any block applies, so a block there that claims only harness
  // names leaves every claim where it was published; recommended or an alias there is still refused (Arc lead, 22 Dec).
  describe("on a row gated by runtime version", () => {
    function gatedClaimant(block: Record<string, unknown>) {
      const { raw, claimantId, holderId } = anthropicWithBlock();
      const claimant = raw.models.find((candidate) => candidate.id === claimantId);
      if (!claimant) {
        throw new Error("no claimant");
      }
      claimant.minRuntimeVersion = "4.0.45";
      claimant.defaultFrom = { requires: CAPABILITY, ...block };
      return { raw, claimantId, holderId };
    }

    it("the publish gate accepts a block that claims only harness names", () => {
      const result = read(gatedClaimant({ harnessNames: { claude: "gated-name", "claude-cli": "gated-name" } }).raw);
      expect(result.ok, JSON.stringify(result)).toBe(true);
    });

    it("the publish gate refuses one that claims recommended, alone or beside harness names", () => {
      for (const block of [{ recommended: true }, { recommended: true, harnessNames: { claude: "gated-name" } }]) {
        const result = read(gatedClaimant(block).raw);
        expect(result.ok, JSON.stringify(block)).toBe(false);
        if (!result.ok) {
          expect(result.errors.join("\n")).toMatch(/so its defaultFrom can claim only harness names/);
        }
      }
    });

    it("the publish gate refuses one that claims an alias, alone or beside harness names", () => {
      for (const block of [
        { alias: "gated-alias" },
        { alias: "gated-alias", harnessNames: { claude: "gated-name" } },
      ]) {
        const result = read(gatedClaimant(block).raw);
        expect(result.ok, JSON.stringify(block)).toBe(false);
        if (!result.ok) {
          expect(result.errors.join("\n")).toMatch(/so its defaultFrom can claim only harness names/);
        }
      }
    });

    it("a runtime too old for the row keeps a harness name on the row that held it", () => {
      const holder = rawFile("anthropic").models.find((candidate) => candidate.recommended === true);
      const name = (holder?.harnessNames as Record<string, string> | undefined)?.claude;
      if (!holder || !name) {
        throw new Error("the recommended Anthropic row has no Claude name");
      }
      const { raw, claimantId } = gatedClaimant({ harnessNames: { claude: name } });
      for (const [runtimeVersion, owner] of [
        ["4.0.44", holder.id],
        ["4.0.45", claimantId],
      ] as const) {
        const result = readProviderFile(raw, {
          provider: "anthropic",
          runtimeVersion,
          lenient: true,
          capabilities: new Set([CAPABILITY]),
        });
        expect(result.ok, JSON.stringify(result)).toBe(true);
        if (result.ok) {
          const owners = result.value.models.filter((candidate) => candidate.harnessNames?.claude === name);
          expect(
            owners.map((candidate) => candidate.id),
            runtimeVersion,
          ).toEqual([owner]);
        }
      }
    });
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

  // A claim that waits for several changes, each naming its own capability (the 5.6 default, 22 Dec 2026).
  describe("a block that requires a list of capabilities", () => {
    const LIST = ["first-change", "second-change", "third-change"];
    const holds = (capabilities: string[], requires: unknown) => {
      const { raw, holderId } = anthropicWithBlock({ requires });
      const result = read(raw, { capabilities: new Set(capabilities), lenient: true });
      if (!result.ok) {
        throw new Error(result.errors.join("\n"));
      }
      return { recommended: result.value.models.find((model) => model.recommended === true)?.id, holderId, result };
    };

    it("applies only in a build that names every one of them", () => {
      const all = holds(LIST, LIST);
      expect(all.recommended).not.toBe(all.holderId);
      for (const missing of LIST) {
        const some = holds(
          LIST.filter((name) => name !== missing),
          LIST,
        );
        expect(some.recommended, `without ${missing}`).toBe(some.holderId);
      }
    });

    it("keeps the old claims for an unknown name in the list", () => {
      const unknown = holds(LIST, [...LIST, "not-in-any-build"]);
      expect(unknown.recommended).toBe(unknown.holderId);
    });

    it("sets aside an empty list, or one with a malformed or repeated name, and keeps the old claims", () => {
      for (const requires of [[], ["first-change", "Not A Name"], ["first-change", "first-change"], [3]]) {
        const bad = holds(LIST, requires);
        expect(bad.recommended, JSON.stringify(requires)).toBe(bad.holderId);
        expect(bad.result.ok && bad.result.ignored.join("\n")).toMatch(/defaultFrom set aside/);
      }
    });

    it("is refused by the publish gate when malformed, and accepted when well formed", () => {
      expect(read(anthropicWithBlock({ requires: [] }).raw).ok).toBe(false);
      const good = read(anthropicWithBlock({ requires: LIST }).raw);
      expect(good.ok, JSON.stringify(good)).toBe(true);
    });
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
    p1p.models = p1p.models.filter(
      (candidate) => candidate.recommended === true || String(candidate.inheritsFrom).startsWith("anthropic/"),
    );
    const template = p1p.models.find((candidate) => typeof candidate.inheritsFrom === "string");
    if (!template) {
      throw new Error("player-one-provider has no Anthropic-inheriting row");
    }
    const child = structuredClone(template);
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
        const inherited = row(resolved.value[1], "inheriting-test-row");
        expect(inherited.defaultFrom).toBeUndefined();
        expect(inherited.recommended).toBeUndefined();
        expect(inherited.alias).toBeUndefined();
        expect(inherited.harnessNames).toBeUndefined();
      }
    }
  });

  it("the publish gate refuses a block on a disabled row", () => {
    const { raw } = anthropicWithBlock();
    const source = raw.models.find(
      (candidate) => candidate.recommended !== true && candidate.defaultFrom === undefined,
    );
    const paused = structuredClone(source) as Record<string, unknown>;
    paused.id = "paused-test-row";
    delete paused.alias;
    delete paused.harnessNames;
    delete paused.defaultFor;
    paused.defaultFrom = { requires: CAPABILITY, alias: "paused-test-alias" };
    (raw.disabled as unknown[]).push(paused);
    const result = read(raw);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.join("\n")).toMatch(/paused-test-row is disabled, so it cannot carry defaultFrom/);
    }
  });

  it("the publish gate refuses a block claiming recommended on a manualOnly row", () => {
    const { raw, claimantId } = anthropicWithBlock();
    const claimant = raw.models.find((candidate) => candidate.id === claimantId);
    if (claimant) {
      claimant.manualOnly = true;
      claimant.minRuntimeVersion = "4.0.45";
    }
    const result = read(raw);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.join("\n")).toMatch(/is manualOnly, so its defaultFrom cannot claim recommended/);
    }
  });

  it("the publish gate refuses two blocks claiming one alias, or one harness name in another case", () => {
    const { raw, claimantId, holderId } = anthropicWithBlock();
    const second = raw.models.find(
      (candidate) =>
        candidate.id !== claimantId && candidate.id !== holderId && candidate.minRuntimeVersion === undefined,
    );
    if (!second) {
      throw new Error("the shipped Anthropic file has fewer than three rows");
    }
    const first = raw.models.find((candidate) => candidate.id === claimantId);
    const block = first?.defaultFrom as { alias: string; harnessNames?: Record<string, string> };
    second.defaultFrom = {
      requires: CAPABILITY,
      alias: block.alias,
      harnessNames: { claude: (block.harnessNames?.claude ?? "x").toUpperCase() },
    };
    const result = read(raw);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const errors = result.errors.join("\n");
      expect(errors).toMatch(new RegExp(`the alias "${block.alias}" is claimed by the defaultFrom blocks of both`));
      if (block.harnessNames?.claude) {
        expect(errors).toMatch(/the claude harness name .* is claimed by the defaultFrom blocks of both/);
      }
    }
  });

  it("applyDefaultFrom leaves its input unchanged and moves a harness name whatever its case", () => {
    const rows = [
      {
        id: "old-row",
        name: "Old",
        recommended: true,
        alias: "tier",
        harnessNames: { claude: "Tier", "claude-cli": "tier" },
      },
      {
        id: "new-row",
        name: "New",
        defaultFrom: { requires: CAPABILITY, recommended: true, alias: "tier", harnessNames: { claude: "tier" } },
      },
    ] as unknown as CatalogueRow[];
    const before = structuredClone(rows);
    const applied = applyDefaultFrom(rows, (name) => name === CAPABILITY);
    expect(rows).toEqual(before);
    expect(applied[0]).toEqual({ id: "old-row", name: "Old", harnessNames: { "claude-cli": "tier" } });
    expect(applied[1]).toMatchObject({
      id: "new-row",
      name: "New",
      recommended: true,
      alias: "tier",
      harnessNames: { claude: "tier" },
    });
    expect(applyDefaultFrom(rows, () => false)).toEqual([before[0], { id: "new-row", name: "New" }]);
  });

  it("applyDefaultFrom records what was taken only when a claim moved off another row", () => {
    const rows = [
      { id: "old-row", name: "Old", harnessNames: { claude: "tier" } },
      { id: "new-row", name: "New", defaultFrom: { requires: CAPABILITY, harnessNames: { claude: "fresh" } } },
      { id: "taker", name: "Taker", defaultFrom: { requires: CAPABILITY, harnessNames: { claude: "tier" } } },
    ] as unknown as CatalogueRow[];
    const applied = applyDefaultFrom(rows, () => true);
    expect(applied[1]).toEqual({ id: "new-row", name: "New", harnessNames: { claude: "fresh" } });
    expect(applied[2].defaultFromTaken).toEqual({ requires: CAPABILITY, harnessNames: { claude: "old-row" } });
  });
});

// The build that ships a catalogue must have every capability that catalogue's own blocks ask for: a name missing here
// means the bundled catalogue's claim never applies in the build it ships with. The names are
// read from the blocks, so a new block or a new name is covered without editing this test.
describe("the shipped catalogue's defaultFrom blocks", () => {
  it("ask only for capabilities this build has", () => {
    const missing: string[] = [];
    for (const [provider, file] of files) {
      for (const model of (file as { models?: Array<Record<string, unknown>> }).models ?? []) {
        const block = model.defaultFrom as { requires?: string | string[] } | undefined;
        if (block?.requires === undefined) {
          continue;
        }
        for (const name of typeof block.requires === "string" ? [block.requires] : block.requires) {
          if (!RUNTIME_CATALOGUE_CAPABILITIES.has(name)) {
            missing.push(`${provider}/${String(model.id)}: ${name}`);
          }
        }
      }
    }
    expect(missing).toEqual([]);
    // And there are blocks to check: the 5.6 rows' and Fable 5.2's at least.
    expect(rawFile("anthropic").models.filter((model) => model.defaultFrom !== undefined).length).toBeGreaterThan(0);
  });
});

// The shipped 5.6 rows move Anthropic's default only in a build that also starts a coding harness on it once its
// connection is known to offer it. A 4.0.76 build names only the chat half (`default-model-fallback`) and must keep
// Opus 5.5 and Sonnet 5.5 as the default and the tiers when this catalogue is published to it (Arc lead, 22 Dec 2026).
describe("the shipped Anthropic 5.6 rows", () => {
  const shipped = (capabilities: string[]) => {
    const result = readProviderFile(rawFile("anthropic"), {
      provider: "anthropic",
      lenient: true,
      capabilities: new Set(capabilities),
    });
    if (!result.ok) {
      throw new Error(result.errors.join("\n"));
    }
    const models = result.value.models;
    return {
      recommended: models.find((model) => model.recommended === true)?.id,
      opus: models.find((model) => model.alias === "opus")?.id,
      sonnet: models.find((model) => model.alias === "sonnet")?.id,
    };
  };

  // One name per change the 5.6 default needs, each added by its own PR in the same change as its code.
  const ALL = [
    "default-model-fallback",
    "harness-default-evidence",
    "claude-code-picker-unnamed",
    "default-model-fallback-unpicked",
    "default-model-fallback-direct-calls",
  ];

  it("asks, on Sonnet 5.6, for exactly the capabilities of every change the 5.6 default needs", () => {
    const blocks = rawFile("anthropic").models.filter(
      (model) => model.defaultFrom !== undefined && model.id !== "claude-fable-5-2",
    );
    expect(blocks.map((model) => String(model.id)).toSorted()).toEqual(["claude-sonnet-5-6"]);
    for (const model of blocks) {
      expect((model.defaultFrom as { requires: unknown }).requires, String(model.id)).toEqual(ALL);
    }
  });

  it("keeps Sonnet 5.5 as the sonnet tier in a build that lacks any one of them, while Opus 5.6 leads directly", () => {
    for (const missing of ALL) {
      expect(shipped(ALL.filter((name) => name !== missing)), `without ${missing}`).toEqual({
        recommended: "claude-opus-5-6",
        opus: "claude-opus-5-6",
        sonnet: "claude-sonnet-5-5",
      });
    }
    // A 4.0.76 build names only the chat fallback.
    expect(shipped(["default-model-fallback"])).toEqual({
      recommended: "claude-opus-5-6",
      opus: "claude-opus-5-6",
      sonnet: "claude-sonnet-5-5",
    });
  });

  it("moves Sonnet to 5.6 in a build that names them all", () => {
    expect(shipped(ALL)).toEqual({
      recommended: "claude-opus-5-6",
      opus: "claude-opus-5-6",
      sonnet: "claude-sonnet-5-6",
    });
  });
});

// Fable 5.2 takes Claude Code's own `fable` name only in a build that sets ANTHROPIC_DEFAULT_FABLE_MODEL: before it, Arc
// 4.0.24 to 4.0.37 started an unpinned claude-agent-acp whose `fable` may run another model (Arc lead, 22 Dec 2026).
describe("the shipped Fable 5.2 row", () => {
  const fable = (capabilities: string[], runtimeVersion?: string) => {
    const result = readProviderFile(rawFile("anthropic"), {
      provider: "anthropic",
      lenient: true,
      capabilities: new Set(capabilities),
      ...(runtimeVersion ? { runtimeVersion } : {}),
    });
    if (!result.ok) {
      throw new Error(result.errors.join("\n"));
    }
    return result.value.models;
  };

  it("asks only for the build that sets Claude Code's Fable variable, and claims nothing but that name", () => {
    const block = rawFile("anthropic").models.find((model) => model.id === "claude-fable-5-2")?.defaultFrom;
    expect(block).toEqual({
      requires: "claude-code-fable-name",
      harnessNames: { claude: "fable", "claude-cli": "fable" },
    });
  });

  it("is named `fable` in a build that has the variable, and nothing else moves", () => {
    const without = fable([]);
    const withName = fable(["claude-code-fable-name"]);
    expect(without.some((model) => Object.values(model.harnessNames ?? {}).includes("fable"))).toBe(false);
    expect(withName.find((model) => model.id === "claude-fable-5-2")?.harnessNames).toEqual({
      claude: "fable",
      "claude-cli": "fable",
    });
    const strip = (models: CatalogueRow[]) =>
      models.map(({ harnessNames: _names, defaultFromTaken: _taken, ...rest }) => rest);
    expect(strip(withName)).toEqual(strip(without));
    // It took the name from no row, so it does not wait for evidence as a row that took a default does.
    expect(withName.find((model) => model.id === "claude-fable-5-2")?.defaultFromTaken).toBeUndefined();
    for (const model of withName.filter((candidate) => candidate.id !== "claude-fable-5-2")) {
      expect(model.harnessNames, model.id).toEqual(
        without.find((candidate) => candidate.id === model.id)?.harnessNames,
      );
    }
  });

  it("is named by no row in a runtime too old for it, which still reads the file", () => {
    const models = fable(["claude-code-fable-name"], "4.0.23");
    expect(models.some((model) => model.id === "claude-fable-5-2")).toBe(false);
    expect(models.some((model) => Object.values(model.harnessNames ?? {}).includes("fable"))).toBe(false);
  });

  it("passes the publish gate", () => {
    const result = readProviderFile(rawFile("anthropic"), { provider: "anthropic" });
    expect(result.ok, JSON.stringify(result)).toBe(true);
  });
});
