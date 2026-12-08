/**
 * Cron reads the one resolver now (agents/session-model-authority.ts), with a
 * tier ABOVE the session pin for the model named for the run being started.
 *
 * These run against the real admission logic (`resolveAllowedModelRef` and the
 * router's own stores) rather than a double, because every case here turns on
 * a distinction that lives inside it: "not permitted here", which will never
 * work and now fails the run by name, against "not answering just now", which
 * is the fallback chain's job and must not. A test that mocked the admission
 * check could not tell those apart, which is precisely the mistake it exists
 * to catch. Fake provider ids throughout (router-testing: never a curated id).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { loadModelCatalogMock } = vi.hoisted(() => ({ loadModelCatalogMock: vi.fn() }));

vi.mock("../../agents/model-catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/model-catalog.js")>()),
  loadModelCatalog: loadModelCatalogMock,
}));

import type { ModelCatalogEntry } from "../../agents/model-catalog.js";
import { setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
import { flushRouterCaches } from "../../agents/routing/router.js";
import {
  flagModelUnavailable,
  readUnavailableModelKeys,
  setModelSwitch,
  setRoutingDbPathForTests,
  writeRoutingTable,
} from "../../agents/routing/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveCronModelSelection, type ResolveCronModelSelectionParams } from "./model-selection.js";

const PERMITTED = "player-one-dev-fake/echo-32k";
const ALSO_PERMITTED = "player-one-dev-fake/echo-64k";
const FORBIDDEN = "player-one-dev-fake/echo-128k";

/**
 * A non-empty `agents.defaults.models` is what turns admission ON: with none
 * configured `buildAllowedModelSet` answers `allowAny` and nothing is ever
 * refused, so a strictness test written without it passes against any code.
 */
const CFG = {
  agents: { defaults: { models: { [PERMITTED]: {} } } },
} as unknown as PlayerOneConfig;

function catalogueRows(): ModelCatalogEntry[] {
  return [
    { provider: "player-one-dev-fake", id: "echo-32k", name: "Echo 32k" },
    { provider: "player-one-dev-fake", id: "echo-64k", name: "Echo 64k" },
  ] as unknown as ModelCatalogEntry[];
}

function freshStores(): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cron-model-authority-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  // Connect the provider every route here names: the router keeps only connected providers' rows.
  upsertProvider(
    { id: "player-one-dev-fake", type: "player-one-dev-fake", enabled: true, discovery: false },
    "operator",
  );
  // A fixture provider is never used by itself (canon/fixture-providers.ts): the operator allows each fake model.
  for (const id of ["echo-32k", "echo-64k", "echo-128k"]) {
    setModelSwitch("chat", `player-one-dev-fake/${id}`, "always");
  }
  flushRouterCaches();
  writeRoutingTable({ default: { models: [PERMITTED, ALSO_PERMITTED] } });
}

beforeEach(() => {
  loadModelCatalogMock.mockReset();
  loadModelCatalogMock.mockResolvedValue(catalogueRows());
  freshStores();
});

afterEach(() => {
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  flushRouterCaches();
});

function selection(overrides: Partial<ResolveCronModelSelectionParams> = {}) {
  return resolveCronModelSelection({
    cfg: CFG,
    cfgWithAgentDefaults: CFG,
    sessionEntry: {},
    routingContext: {},
    payload: { kind: "agentTurn", message: "digest" } as never,
    isGmailHook: false,
    ...overrides,
  });
}

function agentTurn(fields: Record<string, unknown>) {
  return { kind: "agentTurn", message: "digest", ...fields } as never;
}

async function expectSelected(
  overrides: Partial<ResolveCronModelSelectionParams>,
  expected: string,
): Promise<Awaited<ReturnType<typeof selection>>> {
  const result = await selection(overrides);
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(`expected a selection, got ${result.error}`);
  }
  expect(`${result.provider}/${result.model}`).toBe(expected);
  return result;
}

describe("a payload model is strict about PERMISSION", () => {
  it("fails the run by name when the payload names a model this instance does not permit", async () => {
    // [BEHAVIOUR] It used to warn and continue on the agent defaults, so a job
    // pinned to a strong model could run for months on a different one and
    // report itself healthy (the operator's cron ruling, 2026-09-09).
    const result = await selection({ payload: agentTurn({ model: FORBIDDEN }) });
    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error("expected a refusal");
    }
    expect(result.error).toContain(FORBIDDEN);
  });

  it("fails the run by name when the payload names a model the catalogue does not carry, even with admission wide open", async () => {
    // [BEHAVIOUR, tenant-1a2b3c4e 0.3.219 shakedown] With no allowlist configured
    // admission answers allowAny, so `anthropic/claude-nonexistent-9` passed it
    // and the job ran on the routing default, reporting itself healthy. The
    // spawn path refuses the identical string by name; the run tier must too.
    const open = {} as unknown as PlayerOneConfig;
    const result = await selection({
      cfg: open,
      cfgWithAgentDefaults: open,
      payload: agentTurn({ model: "player-one-dev-fake/echo-nonexistent-9" }),
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error("expected a refusal");
    }
    expect(result.error).toContain("player-one-dev-fake/echo-nonexistent-9");
    // The control: the same open admission still runs a model the catalogue carries.
    await expectSelected(
      { cfg: open, cfgWithAgentDefaults: open, payload: agentTurn({ model: PERMITTED }) },
      PERMITTED,
    );
  });

  it("still runs a payload model that is merely UNAVAILABLE, and hands the run a chain", async () => {
    // The regression a careless fix to the case above causes: a job must not
    // die at three in the morning because one provider is down. Availability
    // is the fallback chain's business and no part of admission.
    flagModelUnavailable({ modelKey: PERMITTED, reason: "model_not_found", catalogSignature: "sig" });
    // Prove the instrument is armed before reading anything off it: a flag
    // that never landed would make this case pass against any code at all.
    expect(readUnavailableModelKeys().has(PERMITTED)).toBe(true);

    const result = await expectSelected({ payload: agentTurn({ model: PERMITTED }) }, PERMITTED);
    const chain = [
      `${result.ok && result.route?.primary?.provider}/${result.ok && result.route?.primary?.model}`,
      ...((result.ok && result.route?.fallbacks) || []),
    ];
    expect(chain).toContain(ALSO_PERMITTED);
  });

  it("fails by name when the payload names a level nobody can read", async () => {
    const result = await selection({ payload: agentTurn({ model: PERMITTED, thinking: "enormous" }) });
    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error("expected a refusal");
    }
    expect(result.error).toContain("enormous");
  });
});

describe("a payload model wins for the run it starts", () => {
  const PINNED_SESSION = { modelOverride: "echo-64k", providerOverride: "player-one-dev-fake" };

  it("outranks a pin on the session the run happens in", async () => {
    // [BEHAVIOUR] The core of the cron ruling and the trap in adopting the
    // shared resolver: its plain order puts the session pin ABOVE the spawn,
    // which would let whoever last repinned the chat silently downgrade a job
    // the operator configured.
    await expectSelected({ sessionEntry: { ...PINNED_SESSION }, payload: agentTurn({ model: PERMITTED }) }, PERMITTED);
  });

  it("leaves the session's stored pin exactly as it found it", async () => {
    // For that run only: whoever uses this chat interactively keeps their own
    // choice. The run is a fact, the pin is a wish.
    const sessionEntry = { ...PINNED_SESSION };
    await expectSelected({ sessionEntry, payload: agentTurn({ model: PERMITTED }) }, PERMITTED);
    expect(sessionEntry).toEqual(PINNED_SESSION);
  });

  it("carries the payload's effort with it", async () => {
    const result = await expectSelected(
      { sessionEntry: { ...PINNED_SESSION }, payload: agentTurn({ model: PERMITTED, thinking: "xhigh" }) },
      PERMITTED,
    );
    expect(result.ok && result.effort).toBe("xhigh");
  });

  it("takes the session's pinned LEVEL when the payload names none", async () => {
    // [BEHAVIOUR, operator ruling 2026-09-10] Cron read the pinned model and
    // ignored the pinned level, so a job naming no level took the model from
    // the pin and its effort from the instance defaults -- half a pin honoured
    // and half discarded, silently. Both halves travel together now.
    const result = await expectSelected(
      { sessionEntry: { ...PINNED_SESSION, thinkingLevel: "high" }, payload: agentTurn({}) },
      ALSO_PERMITTED,
    );
    expect(result.ok && result.effort).toBe("high");
  });

  it("still lets the payload's own level outrank the session's pinned one", async () => {
    // The run tier sits above the pin for effort exactly as it does for the
    // model, so a job that names a level is never downgraded by the chat.
    const result = await expectSelected(
      {
        sessionEntry: { ...PINNED_SESSION, thinkingLevel: "low" },
        payload: agentTurn({ model: PERMITTED, thinking: "xhigh" }),
      },
      PERMITTED,
    );
    expect(result.ok && result.effort).toBe("xhigh");
  });

  it("reads the generous spellings the rest of the platform takes", async () => {
    const result = await expectSelected({ payload: agentTurn({ thinking: "extra-high" }) }, PERMITTED);
    expect(result.ok && result.effort).toBe("xhigh");
  });
});

describe("a payload naming nothing resolves exactly as it did", () => {
  it("lets the session pin govern", async () => {
    await expectSelected(
      { sessionEntry: { modelOverride: "echo-64k", providerOverride: "player-one-dev-fake" } },
      ALSO_PERMITTED,
    );
  });

  // Frank, 2026-11-16: a job runs on its own pin, else its agent's models and the rules for jobs. `subagents.model`
  // is the default for an agent's sub-agents, not a job's own pin, so it is no tier here any more.
  it("takes no role default: subagents.model is for sub-agents, and the route answers", async () => {
    await expectSelected(
      { cfg: { ...CFG, agents: { defaults: { ...CFG.agents?.defaults, subagents: { model: ALSO_PERMITTED } } } } },
      PERMITTED,
    );
  });

  it("falls THROUGH a pin this instance no longer permits, to the route", async () => {
    // A stale pin is a wish, not a fact: it drops to the next tier rather than
    // killing a scheduled run, which is the one asymmetry with the run tier.
    await expectSelected(
      { sessionEntry: { modelOverride: "echo-128k", providerOverride: "player-one-dev-fake" } },
      PERMITTED,
    );
  });

  it("ends on the chain's own head when nothing named a model", async () => {
    const result = await expectSelected({}, PERMITTED);
    expect(result.ok && result.effort).toBeUndefined();
  });
});
