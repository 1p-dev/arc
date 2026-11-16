/**
 * A scheduled fire with nothing to run on: no route (no provider connected),
 * no job model, no pin. It refuses before dispatch with the terminal failure's
 * auth arm, the same sentence every turn path gives, and never picks a model.
 * A pin or a job model still runs. Fixture models, so no real model is named.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../../test/helpers/models.js";

const { loadModelCatalogMock } = vi.hoisted(() => ({ loadModelCatalogMock: vi.fn() }));

vi.mock("../../agents/model-catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/model-catalog.js")>()),
  loadModelCatalog: loadModelCatalogMock,
}));

import type { ModelCatalogEntry } from "../../agents/model-catalog.js";
import { formatTerminalModelFailureForUser, noConnectedProviderFailure } from "../../agents/model-fallback-failure.js";
import { setProvidersDbPathForTests } from "../../agents/providers/store.js";
import { flushRouterCaches } from "../../agents/routing/router.js";
import { setRoutingDbPathForTests } from "../../agents/routing/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveCronModelSelection, type ResolveCronModelSelectionParams } from "./model-selection.js";

useFixtureCatalogue();

const PINNED = fixtureModel("api-mini");

beforeEach(() => {
  loadModelCatalogMock.mockReset();
  loadModelCatalogMock.mockResolvedValue([
    { provider: PINNED.provider, id: PINNED.id, name: PINNED.row.name },
  ] as unknown as ModelCatalogEntry[]);
  // An empty routing store and an empty providers store: nothing routes and
  // nothing is connected.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cron-no-provider-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  flushRouterCaches();
});

afterEach(() => {
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  flushRouterCaches();
});

function selection(overrides: Partial<ResolveCronModelSelectionParams> = {}) {
  const cfg = {} as PlayerOneConfig;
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

describe("a cron fire with no provider connected", () => {
  it("refuses with the no-provider refusal and picks no model", async () => {
    await expect(selection()).resolves.toEqual({
      ok: false,
      error: formatTerminalModelFailureForUser(noConnectedProviderFailure()),
    });
  });

  it("still runs on the chat's pin", async () => {
    const result = await selection({
      sessionEntry: { providerOverride: PINNED.provider, modelOverride: PINNED.id },
    });
    expect(result).toMatchObject({ ok: true, provider: PINNED.provider, model: PINNED.id });
  });

  it("still runs on the job's own model", async () => {
    const result = await selection({
      payload: { kind: "agentTurn", message: "digest", model: PINNED.ref } as never,
    });
    expect(result).toMatchObject({ ok: true, provider: PINNED.provider, model: PINNED.id });
  });
});
