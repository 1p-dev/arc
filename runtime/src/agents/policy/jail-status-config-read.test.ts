/**
 * The agent registry reads the config the way the runtime does (review of the
 * jail floor trim follow-ups, 2026-10-20, should-fix 1). It read with a strict
 * `JSON.parse` and no `$include`, so:
 *
 *  - a hand-edited config with a comment, which the runtime loads, never got a
 *    good read, and with the jail status failing closed every agent, main
 *    included, read as jailed and got no tools;
 *  - an agents section moved into an `$include` read as no agents at all, and
 *    every jailed agent read as not jailed.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  invalidateAgentLocalResourcePrincipalCache,
  isAgentJailed,
  isAgentJailedByItsOwnBlock,
  readAgentJailStatus,
} from "./local-resource-principal.js";

let directory = "";
let configPath = "";
const saved = {
  PLAYER_ONE_CONFIG_PATH: process.env.PLAYER_ONE_CONFIG_PATH,
  PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
};

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "jail-status-config-read-"));
  configPath = path.join(directory, "1p.json");
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  process.env.PLAYER_ONE_STATE_DIR = directory;
  invalidateAgentLocalResourcePrincipalCache();
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  invalidateAgentLocalResourcePrincipalCache();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("the agent registry reads the config as the runtime does", () => {
  it("reads a hand-edited config with comments and trailing commas", () => {
    fs.writeFileSync(
      configPath,
      `{
  // edited by hand
  "agents": {
    "list": [
      { "id": "main", "default": true },
      { "id": "shopbot", "sandbox": { "mode": "all" } }, // the public bot
    ],
  },
}
`,
    );
    expect(readAgentJailStatus("main")).toBe("not_jailed");
    expect(readAgentJailStatus("shopbot")).toBe("jailed");
  });

  it("reads an agents section kept in an $include", () => {
    fs.writeFileSync(
      path.join(directory, "agents.json5"),
      JSON.stringify({
        list: [
          { id: "main", default: true },
          { id: "shopbot", sandbox: { mode: "all" } },
        ],
      }),
    );
    fs.writeFileSync(configPath, JSON.stringify({ agents: { $include: "./agents.json5" } }));
    expect(readAgentJailStatus("shopbot")).toBe("jailed");
    expect(readAgentJailStatus("main")).toBe("not_jailed");
  });
});

describe("the instance's default jail, with and without", () => {
  it("jails an agent with no block of its own, which its own block does not", () => {
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        agents: {
          defaults: { sandbox: { mode: "all" } },
          list: [
            { id: "main", default: true },
            { id: "trusted", sandbox: { mode: "off" } },
            { id: "shopbot", sandbox: { mode: "all" } },
          ],
        },
      }),
    );
    expect([isAgentJailed("main"), isAgentJailedByItsOwnBlock("main")]).toEqual([true, false]);
    expect([isAgentJailed("trusted"), isAgentJailedByItsOwnBlock("trusted")]).toEqual([false, false]);
    expect([isAgentJailed("shopbot"), isAgentJailedByItsOwnBlock("shopbot")]).toEqual([true, true]);
  });

  it("fails closed when the registry cannot be read, as the jail check does", () => {
    fs.writeFileSync(configPath, '{"agents": {"list": [{"id": "shopbot", "sandbox": {"mo');
    expect(isAgentJailedByItsOwnBlock("shopbot")).toBe(true);
  });
});
