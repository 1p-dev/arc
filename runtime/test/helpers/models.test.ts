import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseJsonc, readProviderFile } from "../../src/catalog/catalogue-format.js";
import { bundledCatalogue, currentCatalogue } from "../../src/catalog/catalogue-holder.js";
import {
  curatedEffortSpec,
  curatedProviderAccount,
  curatedSuccessor,
  curatedSupportsForcedToolChoice,
  isCuratedModel,
  isDisabledModel,
  sharesTokenizerFamily,
} from "../../src/catalog/curated-models.js";
import { isRemovedModel } from "../../src/catalog/removed-models.js";
import {
  FIXTURE_CATALOGUE_DIR,
  fixtureCatalogue,
  fixtureDisabled,
  fixtureModel,
  fixtureRemoved,
  fixtureSuperseded,
  installFixtureCatalogue,
  loadFixtureCatalogue,
  realCatalogue,
  useFixtureCatalogue,
} from "./models.js";

const fixtureFiles = () =>
  fs
    .readdirSync(FIXTURE_CATALOGUE_DIR)
    .filter((name) => name.endsWith(".jsonc") && name !== "index.jsonc")
    .map((name) => name.slice(0, -".jsonc".length));

describe("the fixture files", () => {
  it("each pass the catalogue's strict schema, and all load", () => {
    for (const provider of fixtureFiles()) {
      const raw = parseJsonc(fs.readFileSync(path.join(FIXTURE_CATALOGUE_DIR, `${provider}.jsonc`), "utf8"));
      const result = readProviderFile(raw, { provider });
      expect(result.ok ? [] : result.errors, provider).toEqual([]);
    }
    expect(
      fixtureCatalogue()
        .providers.map((provider) => provider.id)
        .toSorted(),
    ).toEqual(fixtureFiles().toSorted());
  });

  it("use model ids that are unique across every fixture provider", () => {
    const owners = new Map<string, string[]>();
    for (const provider of fixtureCatalogue().providers) {
      for (const row of [...provider.models, ...provider.disabled]) {
        owners.set(row.id, [...(owners.get(row.id) ?? []), provider.id]);
      }
    }
    const clashes = [...owners]
      .filter(([, providers]) => providers.length > 1)
      .map(([id, p]) => `${id}: ${p.join(", ")}`);
    expect(clashes).toEqual([]);
  });

  it("never use a real provider id", () => {
    const real = new Set(bundledCatalogue().providers.map((provider) => provider.id));
    expect(
      fixtureCatalogue()
        .providers.map((provider) => provider.id)
        .filter((id) => real.has(id)),
    ).toEqual([]);
  });

  it("pick up a lane's own provider file with no edit to the index", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "models-fixture-"));
    try {
      for (const name of fs.readdirSync(FIXTURE_CATALOGUE_DIR)) {
        fs.copyFileSync(path.join(FIXTURE_CATALOGUE_DIR, name), path.join(dir, name));
      }
      const media = parseJsonc(fs.readFileSync(path.join(dir, "player-one-fixture-media.jsonc"), "utf8")) as {
        models: Array<{ id: string }>;
      };
      fs.writeFileSync(
        path.join(dir, "player-one-fixture-lane.jsonc"),
        // Its own rows only: the media file's superseded ids name rows this copy does not have.
        JSON.stringify({
          ...media,
          provider: "player-one-fixture-lane",
          models: [{ ...media.models[0], id: "lane-image" }],
          superseded: {},
        }),
      );
      const loaded = loadFixtureCatalogue(dir);
      const ids = loaded.providers.map((provider) => provider.id);
      // The base files keep their order; a lane's file follows them.
      expect(ids.slice(0, fixtureCatalogue().providers.length)).toEqual(
        fixtureCatalogue().providers.map((provider) => provider.id),
      );
      expect(ids.at(-1)).toBe("player-one-fixture-lane");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the fixture half", () => {
  it("names a model by its id or by provider/id, and lists what exists on a miss", () => {
    const flagship = fixtureModel("api-flagship");
    expect(flagship.ref).toBe(`${flagship.provider}/${flagship.id}`);
    expect(fixtureModel(flagship.ref)).toEqual(flagship);
    expect(() => fixtureModel("no-such-model")).toThrow(/has no model named no-such-model; it has .*api-flagship/);
  });

  it("installs and restores around one test", () => {
    const before = currentCatalogue();
    const restore = installFixtureCatalogue();
    expect(currentCatalogue()).toBe(fixtureCatalogue());
    restore();
    expect(currentCatalogue()).toBe(before);
  });

  describe("while installed", () => {
    useFixtureCatalogue();

    it("is what every catalogue function answers from", () => {
      const flagship = fixtureModel("api-flagship");
      expect(isCuratedModel(flagship.provider, flagship.id)).toBe(true);
      expect(curatedEffortSpec(flagship.provider, flagship.id)?.levels).toEqual(flagship.row.effort?.levels);

      const superseded = fixtureSuperseded();
      expect(curatedSuccessor(superseded.provider, superseded.id)).toBe(superseded.successor.id);

      const removed = fixtureRemoved();
      expect(isRemovedModel(removed.ref)).toBe(true);
      expect(isDisabledModel(fixtureDisabled().ref)).toBe(true);

      const thinker = fixtureModel("api-thinker");
      expect(curatedSupportsForcedToolChoice(thinker.provider, thinker.id)).toBe(false);
      expect(sharesTokenizerFamily(flagship, thinker)).toBe(false);
      expect(curatedProviderAccount(fixtureModel("plan-default").provider)?.accountPlan).toBe(true);
    });

    it("refuses a real query, so the two halves are never mixed", () => {
      expect(() => realCatalogue.recommended(realCatalogue.providers()[0] ?? "")).toThrow(/Use one half per test/);
    });
  });
});

describe("the real half", () => {
  it("answers a role with a row that has it, in catalogue order", () => {
    const [provider] = realCatalogue.chatProviders();
    const recommended = realCatalogue.recommended(provider);
    expect(recommended.row.recommended).toBe(true);
    expect(recommended.provider).toBe(provider);

    const coder = realCatalogue.withCapability("coding");
    expect(coder.row.capabilities?.coding).toBe("native");

    const switchable = realCatalogue.withEffort("off");
    expect(curatedEffortSpec(switchable.provider, switchable.id)?.levels).toContain("off");
    const alwaysOn = realCatalogue.withEffort("always-on");
    expect(curatedEffortSpec(alwaysOn.provider, alwaysOn.id)?.levels).not.toContain("off");
  });

  it("finds a superseded id and its current successor", () => {
    const superseded = realCatalogue.superseded();
    expect(isCuratedModel(superseded.provider, superseded.id)).toBe(false);
    expect(realCatalogue.successorOf(superseded.ref)?.ref).toBe(superseded.successor.ref);
    expect(realCatalogue.successorOf(superseded.successor.ref)).toBeUndefined();
    expect(isDisabledModel(realCatalogue.disabled().ref)).toBe(true);
  });

  it("names what was asked for when nothing matches", () => {
    expect(() => realCatalogue.where("both recommended and never recommended", () => false)).toThrow(
      /no row in the real catalogue is both recommended and never recommended/,
    );
  });
});
