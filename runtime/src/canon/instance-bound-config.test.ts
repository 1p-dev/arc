import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyContainerConfigBootstrap } from "../config/container-bootstrap.js";
import { ALWAYS_ALLOWED_BUNDLED_EXTENSION_IDS } from "../plugins/config-state.js";
import {
  INSTANCE_BOUND_CONFIG_PATHS,
  SEEDED_DEFAULT_CONFIG_PATHS,
  isInstanceBoundConfigPath,
  isSeededDefaultConfigPath,
  withoutInstanceBoundConfig,
} from "./instance-bound-config.js";

// Parity between the boot seeder and the restore: every config path the
// container seeder (`applyContainerConfigBootstrap`) writes must be classified
// by the canon, either as instance-bound (the target keeps its own, the
// restore never writes it) or as a seeded default (the customer's value
// travels and wins). A seeder that starts writing a new path fails here until
// someone decides whose it is.

const here = path.dirname(fileURLToPath(import.meta.url));
const SHIPPED_SEED = path.resolve(here, "..", "..", "..", "ops", "deploy", "1p.json");

type Json = Record<string, unknown>;

function isPlainObject(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Dotted paths whose value differs between two configs: added, removed or
 * changed leaves (an array is a leaf). An object that appears or goes is walked
 * as if the other side held an empty one, so an empty container the seeder
 * creates on the way to a leaf is not itself a write.
 */
function changedPaths(before: unknown, after: unknown, prefix = ""): string[] {
  if (before === undefined && isPlainObject(after)) {
    before = {};
  }
  if (after === undefined && isPlainObject(before)) {
    after = {};
  }
  if (isPlainObject(before) && isPlainObject(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    return [...keys].flatMap((key) => changedPaths(before[key], after[key], prefix ? `${prefix}.${key}` : key));
  }
  return JSON.stringify(before) === JSON.stringify(after) ? [] : [prefix];
}

let root = "";
let containerEnv: NodeJS.ProcessEnv;

function writeManifest(pluginRoot: string, id: string): void {
  fs.mkdirSync(pluginRoot, { recursive: true });
  fs.writeFileSync(path.join(pluginRoot, "1p.plugin.json"), JSON.stringify({ id }), "utf-8");
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "instance-bound-config-"));
  // A container image: the managed WhatsApp extension, the bundled extensions
  // whose old roots retired, and the always-allowed ones, all under dist.
  const bundledRoot = path.join(root, "app");
  for (const id of ["whatsapp", "email", "player-one-models", ...ALWAYS_ALLOWED_BUNDLED_EXTENSION_IDS]) {
    writeManifest(path.join(bundledRoot, "dist", "extensions", id), id);
  }
  const transforms = path.join(root, "home", "node", "hook-transforms");
  fs.mkdirSync(transforms, { recursive: true });
  fs.writeFileSync(path.join(transforms, "shape.mjs"), "export default (x) => x;\n");
  containerEnv = {
    HOME: path.join(root, "home", "node"),
    PLAYER_ONE_BUNDLED_PLUGIN_ROOT: bundledRoot,
    PLAYER_ONE_STATE_DIR: path.join(root, "state"),
    PLAYER_ONE_GATEWAY_PUBLIC_URL: "https://tenant.example.test",
  };
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** Every path the seeder writes when it shapes `input` on this host. */
function seededPaths(input: Json, env: NodeJS.ProcessEnv): string[] {
  const result = applyContainerConfigBootstrap(structuredClone(input), env);
  return result ? changedPaths(input, result.config) : [];
}

function unclassified(paths: string[]): string[] {
  return paths.filter((configPath) => !isInstanceBoundConfigPath(configPath) && !isSeededDefaultConfigPath(configPath));
}

describe("the instance-bound config canon agrees with the boot seeder", () => {
  it("classifies every path the seeder writes into an empty container config", () => {
    const paths = seededPaths({}, containerEnv);
    // Non-vacuous: the seeder really shaped this config.
    expect(paths).toEqual(expect.arrayContaining(["gateway.controlUi.allowedOrigins", "browser.headless"]));
    expect(unclassified(paths)).toEqual([]);
  });

  it("classifies every path the seeder writes into the shipped tenant seed", () => {
    const seed = JSON.parse(fs.readFileSync(SHIPPED_SEED, "utf-8")) as Json;
    const paths = seededPaths(seed, containerEnv);
    expect(paths.length).toBeGreaterThan(0);
    expect(unclassified(paths)).toEqual([]);
  });

  it("classifies every path the seeder rewrites in a customised config", () => {
    const customised: Json = {
      gateway: { controlUi: { dangerouslyDisableDeviceAuth: true, allowedOrigins: ["https://old.example.test"] } },
      hooks: { transformsDir: path.join(containerEnv.HOME!, "hook-transforms") },
      tools: {
        elevated: { enabled: true, allowFrom: {} },
        agentToAgent: { allow: ["main"] },
        sessions: { visibility: "own" },
      },
      agents: { defaults: { subagents: {} } },
      browser: { headless: false },
      channels: { telegram: { enabled: true } },
      plugins: {
        allow: ["team-orchestration", "telegram"],
        load: { paths: ["/app/team-orchestration", "/app/email"] },
        entries: { "team-orchestration": { enabled: true }, "@alfe.ai/player-one-google": { enabled: true } },
        installs: { "team-orchestration": { source: "path", installPath: "/app/team-orchestration" } },
      },
    };
    const paths = seededPaths(customised, containerEnv);
    expect(paths).toEqual(expect.arrayContaining(["hooks.transformsDir", "tools.agentToAgent.allow"]));
    expect(unclassified(paths)).toEqual([]);
  });

  it("classifies what the seeder removes on a bare-metal host", () => {
    const bare = path.join(root, "bare-metal");
    fs.mkdirSync(bare, { recursive: true });
    const input: Json = {
      tools: { elevated: { enabled: true, allowFrom: { webchat: ["*"] } } },
      plugins: { allow: [], entries: { "team-orchestration": { enabled: true } } },
    };
    const paths = seededPaths(input, { ...containerEnv, PLAYER_ONE_BUNDLED_PLUGIN_ROOT: bare });
    expect(paths).toContain("tools.elevated.enabled");
    expect(unclassified(paths)).toEqual([]);
  });

  it("keeps the two lists apart", () => {
    for (const bound of INSTANCE_BOUND_CONFIG_PATHS) {
      expect(isSeededDefaultConfigPath(bound), bound).toBe(false);
    }
    for (const seeded of SEEDED_DEFAULT_CONFIG_PATHS) {
      expect(isInstanceBoundConfigPath(seeded), seeded).toBe(false);
    }
  });
});

describe("withoutInstanceBoundConfig", () => {
  it("drops every instance-bound path and keeps the customer's settings around them", () => {
    const config = {
      gateway: { auth: { token: "t" }, bind: "lan" },
      meta: { lastTouchedVersion: "0.3.280" },
      plugins: { load: { paths: ["/app/x"] }, installs: { x: {} }, entries: { x: { enabled: true } } },
      browser: { headless: false, defaultProfile: "work" },
      tools: { elevated: { enabled: true }, sessions: { visibility: "own" } },
      agents: { defaults: { model: "a/b" } },
    };
    expect(withoutInstanceBoundConfig(config)).toEqual({
      plugins: { entries: { x: { enabled: true } } },
      browser: { defaultProfile: "work" },
      tools: { sessions: { visibility: "own" } },
      agents: { defaults: { model: "a/b" } },
    });
  });

  it("answers prefixes, not substrings", () => {
    expect(isInstanceBoundConfigPath("gateway")).toBe(true);
    expect(isInstanceBoundConfigPath("gateway.auth.token")).toBe(true);
    expect(isInstanceBoundConfigPath("gatewayish")).toBe(false);
    expect(isInstanceBoundConfigPath("plugins.load.paths")).toBe(true);
    expect(isInstanceBoundConfigPath("plugins.load")).toBe(false);
    expect(isInstanceBoundConfigPath("plugins.entries.x")).toBe(false);
  });
});
