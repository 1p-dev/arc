import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FIXTURE_CATALOGUE_DIR, fixtureModel, fixtureSuperseded } from "../../test/helpers/models.js";
import { parseJsonc, readProviderFile, readPublishedIndex } from "./catalogue-format.js";

// A runtime reads a hosted or cached catalogue leniently: that catalogue may
// have been published for a newer runtime, and refusing it over something this
// one does not understand would freeze it on its last good catalogue until it
// is upgraded. The publish gate and the build read strictly, so the same file
// is refused there (models-catalogue-gate.test.ts pins the gate itself).

type Json = Record<string, unknown>;
type Row = Json & { id: string };

function fixtureFile(provider: string): Json & { models: Row[]; superseded: Record<string, string> } {
  return parseJsonc(fs.readFileSync(path.join(FIXTURE_CATALOGUE_DIR, `${provider}.jsonc`), "utf8")) as Json & {
    models: Row[];
    superseded: Record<string, string>;
  };
}

function row(file: { models: Row[] }, id: string): Row {
  const found = file.models.find((candidate) => candidate.id === id);
  if (!found) {
    throw new Error(`no row ${id}`);
  }
  return found;
}

function lenient(raw: unknown, provider: string) {
  return readProviderFile(raw, { provider, lenient: true });
}

function strict(raw: unknown, provider: string) {
  return readProviderFile(raw, { provider });
}

const flagship = fixtureModel("api-flagship");
const mini = fixtureModel("api-mini");
const thinker = fixtureModel("api-thinker");
const API = flagship.provider;

describe("the lenient read of a provider file", () => {
  it("keeps a row with fields this runtime does not know, drops only those fields, and names each", () => {
    const file = fixtureFile(API);
    const target = row(file, flagship.id);
    Object.assign(target, { futureField: 1 });
    Object.assign(target.compat as Json, { futureFlag: true });
    Object.assign(target.effort as Json, { futureKnob: "on" });
    Object.assign((target.effort as Json).toggles as Json, { futureToggle: true });
    Object.assign(target.cost as Json, { futureRate: 1 });
    Object.assign(target.capabilities as Json, { futureRole: "native" });
    Object.assign(target.fast as Json, { futureTierOption: 2 });

    const read = lenient(file, API);
    expect(read.ok).toBe(true);
    if (!read.ok) {
      return;
    }
    const kept = read.value.models.find((candidate) => candidate.id === flagship.id);
    expect(kept).toMatchObject({ id: flagship.id, api: flagship.row.api });
    expect(kept && "futureField" in kept).toBe(false);
    expect(kept?.compat).toEqual(flagship.row.compat);
    expect(kept?.effort).toEqual(flagship.row.effort);
    expect(kept?.cost).toEqual(flagship.row.cost);
    expect(kept?.capabilities).toEqual(flagship.row.capabilities);
    expect(read.ignored).toEqual([
      `${API}/${flagship.id}: unknown field futureField`,
      `${API}/${flagship.id}: unknown field cost.futureRate`,
      `${API}/${flagship.id}: unknown field capabilities.futureRole`,
      `${API}/${flagship.id}: unknown field effort.futureKnob`,
      `${API}/${flagship.id}: unknown field effort.toggles.futureToggle`,
      `${API}/${flagship.id}: unknown field fast.futureTierOption`,
      `${API}/${flagship.id}: unknown field compat.futureFlag`,
    ]);
    // The file passed in is left as it was: the lenient read works on a copy.
    expect(target.futureField).toBe(1);

    const refused = strict(file, API);
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.errors).toEqual(
      expect.arrayContaining([expect.stringContaining('unknown field "futureField"')]),
    );
  });

  it("keeps a provider file with fields it does not know at the top, in the account block and on a removed entry", () => {
    const provider = fixtureModel("plan-default").provider;
    const file = fixtureFile(provider);
    Object.assign(file, { futureSection: { anything: true } });
    Object.assign(file.account as Json, { futureNote: "Later." });
    const api = fixtureFile(API);
    Object.assign((api.removed as Json[])[0], { futureUntil: "2027-01-01" });

    const read = lenient(file, provider);
    expect(read.ok && read.ignored).toEqual([
      `${provider}: unknown field futureSection`,
      `${provider}: unknown field account.futureNote`,
    ]);
    expect(read.ok && read.value.account).toEqual(fixtureFile(provider).account);
    const readApi = lenient(api, API);
    expect(readApi.ok && readApi.ignored).toEqual([`${API}.removed[0]: unknown field futureUntil`]);

    expect(strict(file, provider).ok).toBe(false);
    expect(strict(api, API).ok).toBe(false);
  });

  it("drops a part of an image geometry it does not know, and the block when nothing is left", () => {
    const file = fixtureFile(API);
    const target = row(file, flagship.id);
    Object.assign(target.capabilities as Json, { image: "native" });
    Object.assign(target, { imageGeometry: { sizes: ["1024x1024"], futureQualities: ["high"] } });
    const other = row(file, mini.id);
    Object.assign(other.capabilities as Json, { image: "native" });
    Object.assign(other, { imageGeometry: { futureQualities: ["high"] } });

    const read = lenient(file, API);
    expect(read.ok ? [] : read.errors).toEqual([]);
    if (!read.ok) {
      return;
    }
    expect(read.value.models.find((candidate) => candidate.id === flagship.id)?.imageGeometry).toEqual({
      sizes: ["1024x1024"],
    });
    const kept = read.value.models.find((candidate) => candidate.id === mini.id);
    expect(kept && "imageGeometry" in kept).toBe(false);
    expect(read.ignored).toEqual([
      `${API}/${flagship.id}: unknown field imageGeometry.futureQualities`,
      `${API}/${mini.id}: unknown field imageGeometry.futureQualities`,
    ]);
  });

  it("drops a member it does not know from a list it knows, and keeps the row", () => {
    const file = fixtureFile(API);
    const target = row(file, thinker.id);
    target.input = [...(target.input as string[]), "audio"];
    target.defaultFor = ["future-purpose"];
    const effort = target.effort as { levels: string[] };
    effort.levels = [...effort.levels, "ultra"];

    const read = lenient(file, API);
    expect(read.ok).toBe(true);
    if (!read.ok) {
      return;
    }
    const kept = read.value.models.find((candidate) => candidate.id === thinker.id);
    expect(kept?.input).toEqual(thinker.row.input);
    expect(kept?.effort?.levels).toEqual(thinker.row.effort?.levels);
    // A list left empty is left out, as an author would write it.
    expect(kept && "defaultFor" in kept).toBe(false);
    expect(read.ignored).toEqual([
      `${API}/${thinker.id}: unknown input member "audio"`,
      `${API}/${thinker.id}: unknown defaultFor member "future-purpose"`,
      `${API}/${thinker.id}: unknown effort.levels member "ultra"`,
    ]);
    expect(strict(file, API).ok).toBe(false);
  });

  it("drops only the row whose single-value field holds a value it does not know", () => {
    const file = fixtureFile(API);
    row(file, mini.id).api = "future-api";
    (row(file, thinker.id).capabilities as Json).agentic = "partial";

    const read = lenient(file, API);
    expect(read.ok).toBe(true);
    if (!read.ok) {
      return;
    }
    expect(read.value.models.map((candidate) => candidate.id)).toEqual(
      fixtureFile(API)
        .models.map((candidate) => candidate.id)
        .filter((id) => id !== mini.id && id !== thinker.id),
    );
    const supersededByMini = Object.keys(file.superseded).filter((id) => file.superseded[id] === mini.id);
    expect(read.ignored).toEqual([
      `${API}/${mini.id}: row dropped, because api "future-api" is not a value this runtime knows`,
      `${API}/${thinker.id}: row dropped, because capabilities.agentic "partial" is not a value this runtime knows`,
      ...supersededByMini.map((id) => `${API}: superseded ${id} dropped with its successor ${mini.id}`),
    ]);
    expect(strict(file, API).ok).toBe(false);
  });

  it("drops a row that takes only input kinds it does not know", () => {
    const file = fixtureFile(API);
    row(file, mini.id).input = ["audio"];
    const read = lenient(file, API);
    expect(read.ok && read.value.models.map((candidate) => candidate.id)).not.toContain(mini.id);
    expect(read.ok && read.ignored).toContain(
      `${API}/${mini.id}: row dropped, because it takes no input this runtime knows`,
    );
  });

  it("lets the recommended row go, with the superseded entries that pointed at it", () => {
    // The minRuntimeVersion rule for a gated row: it can be neither recommended
    // nor a successor, so dropping it never breaks the rows that stay. A row
    // dropped for an unknown value is not gated, so the lenient read makes the
    // same guarantee after the fact: superseded entries whose successor went
    // are dropped (pins on them then count as stale and move to the default),
    // and the provider is left with no recommended row, so every reader takes
    // its first row.
    const file = fixtureFile(API);
    row(file, flagship.id).api = "future-api";
    const superseded = fixtureSuperseded();

    const read = lenient(file, API);
    expect(read.ok).toBe(true);
    if (!read.ok) {
      return;
    }
    expect(read.value.models.some((candidate) => candidate.recommended === true)).toBe(false);
    expect(read.value.superseded[superseded.id]).toBeUndefined();
    expect(read.ignored).toEqual(
      expect.arrayContaining([
        `${API}/${flagship.id}: row dropped, because api "future-api" is not a value this runtime knows`,
        `${API}: superseded ${superseded.id} dropped with its successor ${flagship.id}`,
      ]),
    );
    expect(strict(file, API).ok).toBe(false);
  });

  it("still refuses a known field with a wrong shape, as the strict read does", () => {
    const file = fixtureFile(API);
    row(file, mini.id).contextWindow = -1;
    const read = lenient(file, API);
    expect(read.ok).toBe(false);
    expect(!read.ok && read.errors).toEqual([expect.stringContaining("contextWindow must be a positive whole number")]);
  });

  it("reads a file it fully understands exactly as the strict read does", () => {
    const read = lenient(fixtureFile(API), API);
    const reference = strict(fixtureFile(API), API);
    expect(read).toEqual(reference);
    expect(read.ok && read.ignored).toEqual([]);
  });
});

describe("the lenient read of a published index", () => {
  const index = {
    schemaVersion: 1,
    revision: 7,
    news: null,
    providers: [
      {
        id: API,
        sha256: "0".repeat(64),
        url: `${API}.${"0".repeat(16)}.json`,
      },
    ],
  };

  it("keeps an index with fields it does not know, at the top or on an entry", () => {
    const newer = { ...index, futureBanner: "x", providers: [{ ...index.providers[0], futureMirror: "y" }] };
    const read = readPublishedIndex(newer, { lenient: true });
    expect(read).toEqual({
      ok: true,
      value: index,
      ignored: ["index: unknown field futureBanner", "index.providers[0]: unknown field futureMirror"],
    });
    expect(readPublishedIndex(newer).ok).toBe(false);
  });

  it("still refuses a schema version it does not read, so the last good catalogue stays", () => {
    expect(readPublishedIndex({ ...index, schemaVersion: 2 }, { lenient: true }).ok).toBe(false);
  });
});
