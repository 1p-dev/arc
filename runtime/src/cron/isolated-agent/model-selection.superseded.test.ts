/**
 * A model named on a cron job arrives raw: it is not a chat pin, a routing
 * chain or a config key, so none of the passes that move those off a
 * superseded model ever sees it. Cron takes the same step itself, so a job
 * naming a model the catalogue has replaced runs on the replacement rather
 * than being refused as unknown or dispatched as-is.
 *
 * Runs on the fixture catalogue (test/helpers/models.ts): its superseded id
 * and the flagship that replaced it, so no real model is named.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, fixtureSuperseded, useFixtureCatalogue } from "../../../test/helpers/models.js";

const { loadModelCatalogMock } = vi.hoisted(() => ({ loadModelCatalogMock: vi.fn() }));

vi.mock("../../agents/model-catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/model-catalog.js")>()),
  loadModelCatalog: loadModelCatalogMock,
}));

import type { ModelCatalogEntry } from "../../agents/model-catalog.js";
import { setProvidersDbPathForTests } from "../../agents/providers/store.js";
import { flushRouterCaches } from "../../agents/routing/router.js";
import { setRoutingDbPathForTests, writeRoutingTable } from "../../agents/routing/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveCronModelSelection, type ResolveCronModelSelectionParams } from "./model-selection.js";

useFixtureCatalogue();

/** The catalogue the run admits against: the fixture's current chat rows. */
function catalogueRows(): ModelCatalogEntry[] {
  return ["api-flagship", "api-mini"].map((name) => {
    const model = fixtureModel(name);
    return { provider: model.provider, id: model.id, name: model.row.name };
  }) as unknown as ModelCatalogEntry[];
}

beforeEach(() => {
  loadModelCatalogMock.mockReset();
  loadModelCatalogMock.mockResolvedValue(catalogueRows());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cron-model-superseded-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  flushRouterCaches();
  writeRoutingTable({ default: { models: [fixtureModel("api-mini").ref] } });
});

afterEach(() => {
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  flushRouterCaches();
});

function selection(cfg: PlayerOneConfig, overrides: Partial<ResolveCronModelSelectionParams> = {}) {
  return resolveCronModelSelection({
    cfg,
    cfgWithAgentDefaults: cfg,
    sessionEntry: {},
    routingContext: {},
    payload: { kind: "agentTurn", message: "digest" } as never,
    isGmailHook: false,
    ...overrides,
  });
}

function agentTurn(model: string) {
  return { kind: "agentTurn", message: "digest", model } as never;
}

describe("a bare model named on a cron job", () => {
  it("runs on the one catalogue model it names, not on the default route's provider", async () => {
    // The default route is on the fixture's api provider; the job names a row
    // of another fixture provider by its bare id, which no other row has.
    const named = fixtureModel("named-flagship");
    expect(named.provider).not.toBe(fixtureModel("api-mini").provider);
    loadModelCatalogMock.mockResolvedValue([
      ...catalogueRows(),
      { provider: named.provider, id: named.id, name: named.row.name },
    ]);
    const result = await selection({}, { payload: agentTurn(named.id) });
    expect(result).toMatchObject({ ok: true, provider: named.provider, model: named.id });
  });
});

describe("a superseded model named on a cron job", () => {
  it("runs on its successor when nothing narrows admission", async () => {
    const superseded = fixtureSuperseded();
    const result = await selection({}, { payload: agentTurn(superseded.ref) });
    expect(result).toMatchObject({
      ok: true,
      provider: superseded.successor.provider,
      model: superseded.successor.id,
    });
  });

  it("runs on its successor when the allowlist names the superseded model", async () => {
    const superseded = fixtureSuperseded();
    const cfg = { agents: { defaults: { models: { [superseded.ref]: {} } } } } as unknown as PlayerOneConfig;
    const result = await selection(cfg, { payload: agentTurn(superseded.ref) });
    expect(result).toMatchObject({
      ok: true,
      provider: superseded.successor.provider,
      model: superseded.successor.id,
    });
  });

  it("moves a bare superseded id too, qualified with the run's default provider", async () => {
    const superseded = fixtureSuperseded();
    const result = await selection({}, { payload: agentTurn(superseded.id) });
    expect(result).toMatchObject({
      ok: true,
      provider: superseded.successor.provider,
      model: superseded.successor.id,
    });
  });

  it("moves a superseded session pin the job runs in", async () => {
    const superseded = fixtureSuperseded();
    const result = await selection(
      {},
      { sessionEntry: { providerOverride: superseded.provider, modelOverride: superseded.id } },
    );
    expect(result).toMatchObject({
      ok: true,
      provider: superseded.successor.provider,
      model: superseded.successor.id,
    });
  });

  it("leaves a current model as named", async () => {
    const current = fixtureModel("api-mini");
    const result = await selection({}, { payload: agentTurn(current.ref) });
    expect(result).toMatchObject({ ok: true, provider: current.provider, model: current.id });
  });
});
