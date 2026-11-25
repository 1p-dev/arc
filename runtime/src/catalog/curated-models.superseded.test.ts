import { describe, expect, it } from "vitest";
import {
  fixtureModel,
  fixtureRemoved,
  fixtureSuperseded,
  realCatalogue,
  useFixtureCatalogue,
} from "../../test/helpers/models.js";
import { MODEL_KINDS } from "./catalogue-format.js";
import { currentCatalogue } from "./catalogue-holder.js";
import {
  curatedKindDispatchId,
  curatedKindModel,
  curatedKindSuccessor,
  curatedSuccessor,
  isCuratedModel,
  isCurrentRowOrDatedSnapshot,
  isDisabledModel,
  listSupersededModels,
} from "./curated-models.js";

// The superseded map is catalogue-owned: routing chains, config pins and chat
// pins all repoint through curatedSuccessor, so every entry must land on a row
// a run can actually use, in one step.
describe("superseded models in the shipped catalogue", () => {
  it("replaces every entry with a current, enabled row on the same provider", () => {
    for (const { provider, id, successor } of listSupersededModels()) {
      expect({ ref: `${provider}/${id}`, current: isCuratedModel(provider, successor) }).toEqual({
        ref: `${provider}/${id}`,
        current: true,
      });
      expect(isDisabledModel(`${provider}/${successor}`), successor).toBe(false);
    }
  });

  it("never lists a current row as superseded", () => {
    for (const { provider, id } of listSupersededModels()) {
      expect({ ref: `${provider}/${id}`, current: isCuratedModel(provider, id) }).toEqual({
        ref: `${provider}/${id}`,
        current: false,
      });
    }
  });

  // A superseded id that starts with a current row's id (Copilot's `gpt-4.1-mini` beside its `gpt-4.1` row) was read as
  // that row, so its pins were never repointed (A-1125, the 25 Nov 2026 battery).
  it("repoints every superseded id to its successor, even one that starts with a current row's id", () => {
    for (const { provider, id, successor } of listSupersededModels()) {
      expect({ ref: `${provider}/${id}`, to: curatedSuccessor(provider, id) }).toEqual({
        ref: `${provider}/${id}`,
        to: successor,
      });
    }
  });

  it("resolves in one step: no successor is itself superseded", () => {
    for (const { provider, successor } of listSupersededModels()) {
      expect(curatedSuccessor(provider, successor), `${provider}/${successor}`).toBeUndefined();
    }
  });

  it("follows a dated snapshot of a superseded id through its base", () => {
    const superseded = realCatalogue.superseded();
    expect(curatedSuccessor(superseded.provider, superseded.id)).toBe(superseded.successor.id);
    expect(curatedSuccessor(superseded.provider, `${superseded.id}-20260205`)).toBe(superseded.successor.id);
    expect(curatedSuccessor(superseded.provider, `${superseded.id}-2026-04-23`)).toBe(superseded.successor.id);
  });
});

// The same for the other kinds (speech, transcription, realtime, embedding):
// a stored voice or memory setting is sent through curatedKindDispatchId, so
// every entry of a kind block's superseded map, and a dated snapshot of it,
// must land on a current row of the same kind and provider, in one step.
describe("superseded models of the other kinds in the shipped catalogue", () => {
  const entries = () =>
    currentCatalogue().providers.flatMap((provider) =>
      MODEL_KINDS.flatMap((kind) =>
        Object.entries(provider.kinds?.[kind]?.superseded ?? {}).map(([id, successor]) => ({
          provider: provider.id,
          kind,
          id,
          successor,
        })),
      ),
    );

  it("has entries to check in the speech, transcription and realtime blocks", () => {
    for (const kind of ["speech", "transcription", "realtime"] as const) {
      expect(
        entries().some((entry) => entry.kind === kind),
        kind,
      ).toBe(true);
    }
  });

  it("sends every entry, and a dated snapshot of it, as its successor, a current row of the same kind", () => {
    for (const { provider, kind, id, successor } of entries()) {
      const ref = `${provider} ${kind} ${id}`;
      expect(curatedKindModel(kind, provider, id), ref).toBeUndefined();
      expect(curatedKindModel(kind, provider, successor)?.id, ref).toBe(successor);
      expect(curatedKindSuccessor(kind, provider, id), ref).toBe(successor);
      expect(curatedKindDispatchId(kind, provider, id), ref).toBe(successor);
      expect(curatedKindDispatchId(kind, provider, `${id}-2025-08-28`), ref).toBe(successor);
      expect(curatedKindDispatchId(kind, provider, id.toUpperCase()), ref).toBe(successor);
      expect(curatedKindSuccessor(kind, provider, successor), ref).toBeUndefined();
    }
  });
});

// A default is what every new setting gets, and a job that names no model
// runs on it. A row with an announced shutdown (`retiresOn`) is on its way
// out, so it is nobody's default: the revision that learns of the shutdown
// moves the default to the replacement and supersedes the old id, so saved
// choices follow it too (#819: the OpenAI transcription default stayed on a
// model OpenAI removes on 26 Feb 2027).
describe("defaults in the shipped catalogue", () => {
  it("never makes a model with an announced shutdown a default, of chat or of any other kind", () => {
    const retiringDefaults = currentCatalogue().providers.flatMap((provider) => [
      ...provider.models
        .filter((row) => row.retiresOn !== undefined && (row.recommended === true || Boolean(row.defaultFor?.length)))
        .map((row) => `${provider.id}/${row.id} retires on ${row.retiresOn}`),
      ...MODEL_KINDS.flatMap((kind) =>
        (provider.kinds?.[kind]?.models ?? [])
          .filter((row) => row.retiresOn !== undefined && Boolean(row.defaultFor?.length))
          .map((row) => `${provider.id} ${kind} ${row.id} retires on ${row.retiresOn}`),
      ),
    ]);
    expect(retiringDefaults).toEqual([]);
  });
});

describe("curatedSuccessor", () => {
  useFixtureCatalogue();

  it("treats only a date suffix as a snapshot, so a sibling tier keeps its own successor", () => {
    // api-legacy -> api-flagship, and api-legacy-mini -> api-mini: the cheap
    // tier moves to the new cheap tier, and `api-legacy-mini` is a sibling of
    // `api-legacy`, never its snapshot.
    const legacy = fixtureSuperseded();
    const mini = fixtureModel("api-mini");
    expect(curatedSuccessor(legacy.provider, legacy.id)).toBe(legacy.successor.id);
    expect(curatedSuccessor(legacy.provider, `${legacy.id}-mini`)).toBe(mini.id);
    expect(curatedSuccessor(legacy.provider, `${legacy.id}-mini-2026-03-17`)).toBe(mini.id);
    // A withdrawn id is `removed`'s business, never a snapshot of a superseded one.
    expect(curatedSuccessor(legacy.provider, fixtureRemoved().id)).toBeUndefined();
  });

  // The prefix-shadowing trap (models runbook): a current row, or a dated
  // snapshot of one, is never read as a superseded id's snapshot.
  it("leaves a current row alone, dated or not", () => {
    for (const name of ["api-flagship", "api-mini", "api-thinker"]) {
      const model = fixtureModel(name);
      expect(curatedSuccessor(model.provider, model.id)).toBeUndefined();
      expect(curatedSuccessor(model.provider, `${model.id}-20260922`)).toBeUndefined();
    }
  });

  it("counts only a date suffix when asking whether an id still names a current row", () => {
    const flagship = fixtureModel("api-flagship");
    expect(isCurrentRowOrDatedSnapshot(flagship.provider, flagship.id)).toBe(true);
    expect(isCurrentRowOrDatedSnapshot(flagship.provider, `${flagship.id}-20260630`)).toBe(true);
    expect(isCurrentRowOrDatedSnapshot(flagship.provider, `${flagship.id}-2026-06-30`)).toBe(true);
    expect(isCurrentRowOrDatedSnapshot(flagship.provider, `${flagship.id}-mini`)).toBe(false);
    expect(isCurrentRowOrDatedSnapshot(flagship.provider, `${fixtureSuperseded().id}-20260630`)).toBe(false);
    expect(isCurrentRowOrDatedSnapshot("another-provider", flagship.id)).toBe(false);
  });

  it("is scoped to the provider and ignores unknown ids", () => {
    const legacy = fixtureSuperseded();
    expect(curatedSuccessor(fixtureModel("plan-default").provider, legacy.id)).toBeUndefined();
    expect(curatedSuccessor("another-provider", legacy.id)).toBeUndefined();
    expect(curatedSuccessor(legacy.provider, "not-a-known-model")).toBeUndefined();
    expect(curatedSuccessor("", legacy.id)).toBeUndefined();
  });
});
