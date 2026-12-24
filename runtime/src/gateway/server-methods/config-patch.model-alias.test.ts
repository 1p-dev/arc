/**
 * A model alias follows what the operator writes through config.patch: a key
 * written without an alias stays without one, a null on an entry's alias
 * clears it, and a second model may not take an alias another already has.
 *
 * The catalogue labels a key with its row's alias when the key has none. That
 * label used to be refilled straight after a null cleared it, and written to
 * the file with any key added later, so after moving `opus` to a newer model
 * and re-adding the older one, both answered to `opus` (and the alias index
 * silently kept whichever came last).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../../test/helpers/models.js";
import { buildModelAliasIndex } from "../../agents/model-selection.js";
import { PLAYER_ONE_CONFIG_FILENAME } from "../../canon/config-path.js";
import { clearConfigCache, loadConfig } from "../../config/config.js";
import { ADMIN_SCOPE } from "../method-scopes.js";
import { GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import type { GatewayClient } from "./types.js";

vi.mock("../../channels/plugins/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../channels/plugins/index.js")>()),
  listChannelPlugins: () => [],
}));
vi.mock("../../plugins/loader.js", async () => {
  const { createEmptyPluginRegistry } = await import("../../plugins/registry-empty.js");
  return { loadPlayerOnePlugins: () => createEmptyPluginRegistry() };
});
vi.mock("../../infra/restart.js", () => ({
  scheduleGatewaySigusr1Restart: vi.fn(() => ({ scheduled: false, coalesced: false, delayMs: 0 })),
}));

const { configHandlers } = await import("./config.js");

const ENV_KEYS = ["PLAYER_ONE_HOME", "PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH"] as const;
const savedEnv: Record<string, string | undefined> = {};
let stateDir = "";
let configPath = "";

function operator(): GatewayClient {
  return {
    connect: {
      role: "operator",
      scopes: [ADMIN_SCOPE],
      client: { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, displayName: "Arc Web UI" },
    },
  } as unknown as GatewayClient;
}

async function call(method: "config.get" | "config.patch" | "config.set", params: Record<string, unknown>) {
  const respond = vi.fn();
  await configHandlers[method]({
    params,
    respond: respond as never,
    context: { logGateway: { info: vi.fn(), warn: vi.fn() }, broadcast: vi.fn() } as never,
    client: operator(),
    req: { type: "req", id: "1", method },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0] as [boolean, Record<string, unknown> | undefined, { message?: string } | undefined];
}

async function patch(models: Record<string, unknown>) {
  const [, got] = await call("config.get", {});
  return call("config.patch", {
    raw: JSON.stringify({ agents: { defaults: { models } } }),
    baseHash: got?.hash,
    acknowledged_skills_loaded: true,
  });
}

function diskModels(): Record<string, Record<string, unknown>> {
  const disk = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
    agents?: { defaults?: { models?: Record<string, Record<string, unknown>> } };
  };
  return disk.agents?.defaults?.models ?? {};
}

/** The model an alias names in the config the runtime loads. */
function aliasTarget(alias: string): string | undefined {
  clearConfigCache();
  const hit = buildModelAliasIndex({ cfg: loadConfig() }).byAlias.get(alias.toLowerCase());
  return hit ? `${hit.ref.provider}/${hit.ref.model}` : undefined;
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
  }
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "config-patch-alias-"));
  configPath = path.join(stateDir, PLAYER_ONE_CONFIG_FILENAME);
  process.env.PLAYER_ONE_HOME = stateDir;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  clearConfigCache();
});

afterEach(() => {
  clearConfigCache();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = savedEnv[key];
    }
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("config.patch and model aliases", () => {
  useFixtureCatalogue();

  it("moves a catalogue alias to another model, and re-adding the old model does not take it back", async () => {
    // `older` carries the catalogue's alias; `newer` is the model the operator moves it to.
    const older = fixtureModel("l2-flagship");
    const newer = fixtureModel("l2-describer");
    const alias = older.row.alias;
    expect(alias, "fixture row with an alias").toBeTruthy();
    fs.writeFileSync(
      configPath,
      `${JSON.stringify({ agents: { defaults: { models: { [older.ref]: { params: { temperature: 0.5 } } } } } }, null, 2)}\n`,
    );
    expect(aliasTarget(alias!)).toBe(older.ref);

    // 1. Give the alias to the newer model and clear it on the older one.
    const [ok1, , err1] = await patch({ [newer.ref]: { alias }, [older.ref]: { alias: null } });
    expect(ok1, err1?.message).toBe(true);
    expect(diskModels()[older.ref]).toEqual({ params: { temperature: 0.5 } });
    expect(diskModels()[newer.ref]).toEqual({ alias });
    expect(aliasTarget(alias!)).toBe(newer.ref);

    // 2. Remove the older model.
    const [ok2, , err2] = await patch({ [older.ref]: null });
    expect(ok2, err2?.message).toBe(true);
    expect(diskModels()[older.ref]).toBeUndefined();

    // 3. Re-add it with params only: it comes back without an alias, on disk and in the loaded config.
    const [ok3, , err3] = await patch({ [older.ref]: { params: { temperature: 0.2 } } });
    expect(ok3, err3?.message).toBe(true);
    expect(diskModels()[older.ref]).toEqual({ params: { temperature: 0.2 } });
    clearConfigCache();
    expect(loadConfig().agents?.defaults?.models?.[older.ref]?.alias).toBeUndefined();
    expect(aliasTarget(alias!)).toBe(newer.ref);
  });

  it("saves a key written without an alias without one, though the loaded config shows the catalogue's", async () => {
    const older = fixtureModel("l2-flagship");
    const alias = older.row.alias!;
    fs.writeFileSync(configPath, `${JSON.stringify({ agents: { defaults: { models: {} } } })}\n`);

    const [ok, , err] = await patch({ [older.ref]: { params: { temperature: 0.3 } } });
    expect(ok, err?.message).toBe(true);
    expect(diskModels()[older.ref]).toEqual({ params: { temperature: 0.3 } });
    // The catalogue still labels it on load, so the name works, and can move later.
    expect(aliasTarget(alias)).toBe(older.ref);
  });

  it("gives another model a catalogue-filled alias without touching the key it was filled on", async () => {
    const older = fixtureModel("l2-flagship");
    const newer = fixtureModel("l2-describer");
    const alias = older.row.alias!;
    fs.writeFileSync(configPath, `${JSON.stringify({ agents: { defaults: { models: { [older.ref]: {} } } } })}\n`);
    expect(aliasTarget(alias)).toBe(older.ref);

    const [ok, , err] = await patch({ [newer.ref]: { alias } });
    expect(ok, err?.message).toBe(true);
    expect(diskModels()).toEqual({ [older.ref]: {}, [newer.ref]: { alias } });
    expect(aliasTarget(alias)).toBe(newer.ref);
  });

  it("config.set of a config.get round trip saves no filled alias, and lets the alias move", async () => {
    const older = fixtureModel("l2-flagship");
    const newer = fixtureModel("l2-describer");
    const alias = older.row.alias!;
    fs.writeFileSync(configPath, `${JSON.stringify({ agents: { defaults: { models: { [older.ref]: {} } } } })}\n`);

    // The caller re-sends what config.get showed (the filled alias included) and adds a model.
    const [, got] = await call("config.get", {});
    const doc = structuredClone(got?.config) as {
      agents: { defaults: { models: Record<string, { alias?: string }> } };
    };
    expect(doc.agents.defaults.models[older.ref]?.alias).toBe(alias);
    doc.agents.defaults.models[newer.ref] = {};
    const [ok, , err] = await call("config.set", {
      raw: JSON.stringify(doc),
      baseHash: got?.hash,
      acknowledged_skills_loaded: true,
    });
    expect(ok, err?.message).toBe(true);
    expect(diskModels()).toEqual({ [older.ref]: {}, [newer.ref]: {} });

    // A second round trip that gives the alias to the newer model is a move, not a clash.
    const [, got2] = await call("config.get", {});
    const doc2 = structuredClone(got2?.config) as typeof doc;
    doc2.agents.defaults.models[newer.ref] = { alias };
    const [ok2, , err2] = await call("config.set", {
      raw: JSON.stringify(doc2),
      baseHash: got2?.hash,
      acknowledged_skills_loaded: true,
    });
    expect(ok2, err2?.message).toBe(true);
    expect(diskModels()).toEqual({ [older.ref]: {}, [newer.ref]: { alias } });
    expect(aliasTarget(alias)).toBe(newer.ref);
  });

  it("refuses a write that gives a second model an alias one already has, with the reason", async () => {
    const older = fixtureModel("l2-flagship");
    const newer = fixtureModel("l2-describer");
    const alias = older.row.alias!;
    fs.writeFileSync(configPath, `${JSON.stringify({ agents: { defaults: { models: { [older.ref]: {} } } } })}\n`);
    const before = fs.readFileSync(configPath, "utf8");

    // Explicit on the new key, catalogue-given on the old one: still two models for one name.
    const [ok, , err] = await patch({ [newer.ref]: { alias: alias.toUpperCase() }, [older.ref]: { alias } });
    expect(ok).toBe(false);
    expect(err?.message).toContain(`alias "${alias}"`);
    expect(err?.message).toContain(older.ref);
    expect(fs.readFileSync(configPath, "utf8")).toBe(before);

    // Moving it in one write (blank on the old key) is accepted.
    const [okMove, , errMove] = await patch({ [newer.ref]: { alias }, [older.ref]: { alias: "" } });
    expect(okMove, errMove?.message).toBe(true);
    expect(aliasTarget(alias)).toBe(newer.ref);
  });

  it("still lets a config that already holds a clash be written, and repaired", async () => {
    const older = fixtureModel("l2-flagship");
    const newer = fixtureModel("l2-describer");
    const alias = older.row.alias!;
    fs.writeFileSync(
      configPath,
      `${JSON.stringify({ agents: { defaults: { models: { [newer.ref]: { alias }, [older.ref]: { alias } } } } })}\n`,
    );
    // The index keeps the last key: the clash this change stops new writes from making.
    expect(aliasTarget(alias)).toBe(older.ref);

    const [okOther, , errOther] = await patch({ [newer.ref]: { alias, params: { temperature: 0.1 } } });
    expect(okOther, errOther?.message).toBe(true);

    const [okNull, , errNull] = await patch({ [older.ref]: { alias: null } });
    expect(okNull, errNull?.message).toBe(true);
    expect(diskModels()[older.ref]).toEqual({});
    expect(aliasTarget(alias)).toBe(newer.ref);
  });
});
