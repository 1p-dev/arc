import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { easyConfigHomePath as configHomePath, resolveEasyCanonicalAuthDir as getCanonicalAuthDir, resolveEasyConfigHome as getConfigHome, resolveEasyConfigPath as getConfigPath, resolveEasyCustomSkillsDir as getCustomSkillsDir, resolveEasyStateDir as getOpenclawDir, resolveEasyWorkspacesDir as getWorkspacesDir, easyStatePath as statePath, easyWorkspaceDir as workspaceDir } from "../../easyclaw/src/canon/paths.js";
// getStateDir / workspaceStatePath were trimmed from the seam with chunk 23's
// boot move (their last plugin consumers left); the contract they pinned is
// the canon's, held to the same cases.
import {
  resolveEasyStateDir as getStateDir,
  easyWorkspaceStatePath as workspaceStatePath,
} from "../../easyclaw/src/canon/paths.js";
import {
  resolveEasyCanonicalAuthDir,
  resolveEasyConfigHome,
  resolveEasyConfigPath,
  resolveEasyCustomSkillsDir,
  resolveEasyStateDir,
  resolveEasyWorkspacesDir,
} from "../../easyclaw/src/canon/paths.js";
import { resolveCanonicalConfigPath, resolveStateDir } from "../../easyclaw/src/config/paths.js";

/**
 * The plugin's path helpers at the boundary that survived the move into the
 * gateway canon: the names the plugin imports through the `easy-paths` seam,
 * and the answers they give on the two layouts the platform actually runs.
 * The last block is the parity pin: every old name answers exactly as the
 * canon and as the gateway's own resolvers (`config/paths.ts`).
 *
 *   bare metal (mai, host.example.com): no OPENCLAW_STATE_DIR -- the state dir IS the config
 *                           home, `~/.openclaw`.
 *   k8s tenant:             OPENCLAW_STATE_DIR is a separate PVC mount
 *                           (`/data/state`) and the config home stays under
 *                           HOME (`/home/node/.openclaw`).
 *
 * Every layout is driven through the environment, never through an `os` mock:
 * OPENCLAW_HOME is honoured by the plugin and the gateway alike, so it is the
 * one knob that puts both resolvers in the same temp home. The last block pins
 * the OPENCLAW_STATE_DIR / OPENCLAW_CONFIG_PATH semantic the plugin shares with
 * the gateway since #647: trimmed, `~`-expanded, resolved.
 */

const ENV_KEYS = ["OPENCLAW_HOME", "OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH"] as const;
const saved: Record<string, string | undefined> = {};
let root: string;
let home: string;

function layoutBareMetal(): { configHome: string } {
  delete process.env.OPENCLAW_STATE_DIR;
  delete process.env.OPENCLAW_CONFIG_PATH;
  process.env.OPENCLAW_HOME = home;
  const configHome = path.join(home, ".openclaw");
  fs.mkdirSync(configHome, { recursive: true });
  return { configHome };
}

function layoutK8s(): { configHome: string; stateDir: string } {
  const { configHome } = layoutBareMetal();
  const stateDir = path.join(root, "data", "state");
  fs.mkdirSync(stateDir, { recursive: true });
  process.env.OPENCLAW_STATE_DIR = stateDir;
  return { configHome, stateDir };
}

beforeEach(() => {
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  root = fs.mkdtempSync(path.join(os.tmpdir(), "easy-paths-"));
  home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  fs.rmSync(root, { recursive: true, force: true });
});

describe("bare metal: the state dir is the config home", () => {
  it("state dir, config home and config path all sit under ~/.openclaw", () => {
    const { configHome } = layoutBareMetal();
    // An existing install: the config file is present under the old name.
    // (Since the amended 1.1 ruling a config-less directory answers
    // easy.json for a FIRST write; the existing-install answer is pinned
    // here and the fresh default in its own case below.)
    fs.writeFileSync(path.join(configHome, "openclaw.json"), "{}\n", "utf-8");
    expect(getConfigHome()).toBe(configHome);
    expect(getStateDir()).toBe(configHome);
    expect(getStateDir()).toBe(getConfigHome());
    expect(getConfigPath()).toBe(path.join(configHome, "openclaw.json"));
  });

  it("a first write on an existing old-named home creates easy.json (fresh-file default)", () => {
    const { configHome } = layoutBareMetal();
    expect(getConfigPath()).toBe(path.join(configHome, "easy.json"));
  });

  it("state-dir files and config-home files land in the same tree", () => {
    const { configHome } = layoutBareMetal();
    expect(statePath("jobs", "orchestration.db")).toBe(
      path.join(configHome, "jobs", "orchestration.db"),
    );
    expect(configHomePath("skills", "x", "SKILL.md")).toBe(
      path.join(configHome, "skills", "x", "SKILL.md"),
    );
    expect(getOpenclawDir()).toBe(getStateDir());
  });
});

describe("k8s: the state dir is a separate mount, the config home stays under HOME", () => {
  it("runtime state resolves to OPENCLAW_STATE_DIR", () => {
    const { stateDir } = layoutK8s();
    // A provisioned tenant: the seed config exists under the old name.
    fs.writeFileSync(path.join(stateDir, "openclaw.json"), "{}\n", "utf-8");
    expect(getStateDir()).toBe(stateDir);
    expect(getConfigPath()).toBe(path.join(stateDir, "openclaw.json"));
    expect(statePath("agents", "main", "sessions")).toBe(
      path.join(stateDir, "agents", "main", "sessions"),
    );
  });

  it("the HOME-managed trees do NOT follow the state dir", () => {
    const { configHome, stateDir } = layoutK8s();
    expect(getConfigHome()).toBe(configHome);
    expect(getConfigHome()).not.toBe(stateDir);
    expect(getWorkspacesDir()).toBe(path.join(configHome, "workspaces"));
    expect(workspaceDir("bay")).toBe(path.join(configHome, "workspaces", "bay"));
    expect(getCustomSkillsDir()).toBe(path.join(configHome, "custom-skills"));
    expect(getCanonicalAuthDir()).toBe(path.join(configHome, "agents", "default", "agent"));
  });

  it("a same-named config file under the config home is NOT the live config", () => {
    const { configHome, stateDir } = layoutK8s();
    fs.writeFileSync(path.join(stateDir, "openclaw.json"), "{}\n", "utf-8");
    fs.writeFileSync(path.join(configHome, "openclaw.json"), "{}\n", "utf-8");
    expect(getConfigPath()).toBe(path.join(stateDir, "openclaw.json"));
  });
});

describe("explicit overrides", () => {
  it("OPENCLAW_CONFIG_PATH names the config file without moving the state dir", () => {
    const { stateDir } = layoutK8s();
    const explicit = path.join(root, "elsewhere", "openclaw.json");
    process.env.OPENCLAW_CONFIG_PATH = explicit;
    expect(getConfigPath()).toBe(explicit);
    expect(getStateDir()).toBe(stateDir);
  });

  it("OPENCLAW_HOME moves the config home, including a ~-prefixed value", () => {
    layoutBareMetal();
    // Barren homes under the override answer the Easy name since the
    // amended 1.1 ruling: a fresh location is born on ~/.easy.
    process.env.OPENCLAW_HOME = "/opt/oc-home";
    expect(getConfigHome()).toBe(path.join("/opt/oc-home", ".easy"));
    process.env.OPENCLAW_HOME = "~/nested";
    expect(getConfigHome()).toBe(path.join(os.homedir(), "nested", ".easy"));
  });

  it('a blank, "undefined" or "null" OPENCLAW_HOME falls back to the OS home', () => {
    layoutBareMetal();
    for (const junk of ["  ", "undefined", "null"]) {
      process.env.OPENCLAW_HOME = junk;
      expect(getConfigHome()).toBe(path.join(os.homedir(), ".openclaw"));
    }
  });

  it("the OS home is the default when OPENCLAW_HOME is unset (HOME is set on every host)", () => {
    layoutBareMetal();
    delete process.env.OPENCLAW_HOME;
    expect(getConfigHome()).toBe(path.join(os.homedir(), ".openclaw"));
  });
});

describe("workspace-state path", () => {
  it("sits at <workspace>/.openclaw/workspace-state.json, wherever the workspace is", () => {
    expect(workspaceStatePath("/srv/ws/bay")).toBe(
      path.join("/srv/ws/bay", ".openclaw", "workspace-state.json"),
    );
  });
});

// The drift the config-write audit recorded (planning/single-source-of-truth/
// config-write-map.md, defect candidate 2; #647): the gateway reads
// OPENCLAW_STATE_DIR and OPENCLAW_CONFIG_PATH trimmed, `~`-expanded and
// resolved; the plugin read the raw string. One padded override sent the two
// halves of one process to different files. The cases below are the gateway's
// semantic, which the plugin now shares.
describe("env overrides are read the gateway's way (trim, ~-expand, resolve)", () => {
  it("OPENCLAW_STATE_DIR is trimmed", () => {
    const { stateDir } = layoutK8s();
    process.env.OPENCLAW_STATE_DIR = `  ${stateDir}  `;
    expect(getStateDir()).toBe(stateDir);
  });

  it("OPENCLAW_STATE_DIR is ~-expanded against the effective home", () => {
    layoutBareMetal();
    process.env.OPENCLAW_STATE_DIR = "~/state";
    expect(getStateDir()).toBe(path.join(home, "state"));
  });

  it("OPENCLAW_CONFIG_PATH is trimmed", () => {
    layoutK8s();
    const explicit = path.join(root, "cfg", "openclaw.json");
    process.env.OPENCLAW_CONFIG_PATH = `  ${explicit}  `;
    expect(getConfigPath()).toBe(explicit);
  });

  it("OPENCLAW_CONFIG_PATH is ~-expanded against the effective home", () => {
    layoutBareMetal();
    process.env.OPENCLAW_CONFIG_PATH = "~/cfg/openclaw.json5";
    expect(getConfigPath()).toBe(path.join(home, "cfg", "openclaw.json5"));
  });

  it("a blank OPENCLAW_CONFIG_PATH is ignored", () => {
    const { stateDir } = layoutK8s();
    fs.writeFileSync(path.join(stateDir, "openclaw.json"), "{}\n", "utf-8");
    process.env.OPENCLAW_CONFIG_PATH = "   ";
    expect(getConfigPath()).toBe(path.join(stateDir, "openclaw.json"));
  });
});

describe("parity: the plugin's names, the canon and the gateway's resolvers agree", () => {
  it("on bare metal", () => {
    layoutBareMetal();
    expect(getStateDir()).toBe(resolveEasyStateDir());
    expect(getStateDir()).toBe(resolveStateDir());
    expect(getConfigPath()).toBe(resolveEasyConfigPath());
    expect(getConfigPath()).toBe(resolveCanonicalConfigPath());
    expect(getConfigHome()).toBe(resolveEasyConfigHome());
    expect(getWorkspacesDir()).toBe(resolveEasyWorkspacesDir());
    expect(getCustomSkillsDir()).toBe(resolveEasyCustomSkillsDir());
    expect(getCanonicalAuthDir()).toBe(resolveEasyCanonicalAuthDir());
  });

  it("on k8s", () => {
    layoutK8s();
    expect(getStateDir()).toBe(resolveEasyStateDir());
    expect(getStateDir()).toBe(resolveStateDir());
    expect(getConfigPath()).toBe(resolveEasyConfigPath());
    expect(getConfigPath()).toBe(resolveCanonicalConfigPath());
    expect(getConfigHome()).toBe(resolveEasyConfigHome());
    expect(getWorkspacesDir()).toBe(resolveEasyWorkspacesDir());
    expect(getCustomSkillsDir()).toBe(resolveEasyCustomSkillsDir());
    expect(getCanonicalAuthDir()).toBe(resolveEasyCanonicalAuthDir());
  });

  it("with the env overrides padded and ~-valued", () => {
    layoutK8s();
    process.env.OPENCLAW_STATE_DIR = "  ~/state  ";
    process.env.OPENCLAW_CONFIG_PATH = " ~/cfg/openclaw.json ";
    expect(getStateDir()).toBe(resolveStateDir());
    expect(getConfigPath()).toBe(resolveCanonicalConfigPath());
  });
});
