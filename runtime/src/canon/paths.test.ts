import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveCanonicalAuthStorePath } from "../agents/auth-profiles/paths.js";
import { resolveAgentsDir } from "../config/agent-files.js";
import * as gatewayPaths from "../config/paths.js";
import {
  CONFIG_FILENAME,
  resolveCanonicalConfigPath,
  resolveConfigPath,
  resolveConfigPathCandidate,
  resolveStateDir,
} from "./config-path.js";
import {
  AGENTS_DIRNAME,
  CUSTOM_SKILLS_DIRNAME,
  easyConfigHomePath,
  easyStatePath,
  easyWorkspaceDir,
  easyWorkspaceStatePath,
  resolveEasyAgentDir,
  resolveEasyAgentsDir,
  resolveEasyCanonicalAuthDir,
  resolveEasyConfigHome,
  resolveEasyConfigPath,
  resolveEasyCustomSkillsDir,
  resolveEasyStateDir,
  resolveEasyWorkspaceBase,
  resolveEasyWorkspacesDir,
  fromFoldPath,
  toFoldPath,
  WORKSPACES_DIRNAME,
} from "./paths.js";

/**
 * The layout fact on the two layouts the platform runs. Every case builds its
 * env by hand: HOME for the effective home, EASY_STATE_DIR for the k8s
 * split. Nothing here mocks `os`.
 */

const tempDirs: string[] = [];

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "canon-paths-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

/** Bare metal: HOME set, no state override, `~/.openclaw` exists. */
function bareMetal(): { env: NodeJS.ProcessEnv; home: string; configHome: string } {
  const root = makeTempRoot();
  const home = path.join(root, "home");
  const configHome = path.join(home, ".openclaw");
  fs.mkdirSync(configHome, { recursive: true });
  return { env: { HOME: home } as NodeJS.ProcessEnv, home, configHome };
}

/** k8s tenant: the state dir is a separate mount; the config home stays under HOME. */
function k8s(): { env: NodeJS.ProcessEnv; home: string; configHome: string; stateDir: string } {
  const bare = bareMetal();
  const stateDir = path.join(path.dirname(bare.home), "data", "state");
  fs.mkdirSync(stateDir, { recursive: true });
  return {
    ...bare,
    stateDir,
    env: { ...bare.env, EASY_STATE_DIR: stateDir } as NodeJS.ProcessEnv,
  };
}

describe("canon paths: bare metal, where the state dir is the config home", () => {
  it("state dir, config home and config path all sit under ~/.openclaw", () => {
    const { env, configHome } = bareMetal();
    // An existing install: the config file is present under the old name.
    fs.writeFileSync(path.join(configHome, CONFIG_FILENAME), "{}\n", "utf-8");
    expect(resolveEasyConfigHome(env)).toBe(configHome);
    expect(resolveEasyStateDir(env)).toBe(configHome);
    expect(resolveEasyConfigPath(env)).toBe(path.join(configHome, CONFIG_FILENAME));
  });

  it("every derived tree hangs off the one root", () => {
    const { env, configHome } = bareMetal();
    expect(resolveEasyAgentsDir(env)).toBe(path.join(configHome, AGENTS_DIRNAME));
    expect(resolveEasyAgentDir("main", env)).toBe(path.join(configHome, AGENTS_DIRNAME, "main"));
    expect(resolveEasyWorkspacesDir(env)).toBe(path.join(configHome, WORKSPACES_DIRNAME));
    expect(easyWorkspaceDir("bay", env)).toBe(path.join(configHome, WORKSPACES_DIRNAME, "bay"));
    expect(resolveEasyCustomSkillsDir(env)).toBe(path.join(configHome, CUSTOM_SKILLS_DIRNAME));
    expect(resolveEasyCanonicalAuthDir(env)).toBe(path.join(configHome, AGENTS_DIRNAME, "default", "agent"));
  });
});

describe("canon paths: k8s, where the state dir is a separate mount", () => {
  it("runtime state follows EASY_STATE_DIR", () => {
    const { env, stateDir } = k8s();
    // A provisioned tenant: the seed config exists under the old name.
    fs.writeFileSync(path.join(stateDir, CONFIG_FILENAME), "{}\n", "utf-8");
    expect(resolveEasyStateDir(env)).toBe(stateDir);
    expect(resolveEasyConfigPath(env)).toBe(path.join(stateDir, CONFIG_FILENAME));
    expect(resolveEasyAgentsDir(env)).toBe(path.join(stateDir, AGENTS_DIRNAME));
    expect(resolveEasyAgentDir("bay", env)).toBe(path.join(stateDir, AGENTS_DIRNAME, "bay"));
  });

  it("the HOME-managed trees do NOT follow the state dir", () => {
    const { env, configHome, stateDir } = k8s();
    expect(resolveEasyConfigHome(env)).toBe(configHome);
    expect(resolveEasyConfigHome(env)).not.toBe(stateDir);
    expect(resolveEasyWorkspacesDir(env)).toBe(path.join(configHome, WORKSPACES_DIRNAME));
    expect(resolveEasyCustomSkillsDir(env)).toBe(path.join(configHome, CUSTOM_SKILLS_DIRNAME));
    expect(resolveEasyCanonicalAuthDir(env)).toBe(path.join(configHome, AGENTS_DIRNAME, "default", "agent"));
  });

  it("a same-named config file under the config home is NOT the live config", () => {
    const { env, configHome, stateDir } = k8s();
    fs.writeFileSync(path.join(stateDir, CONFIG_FILENAME), "{}\n", "utf-8");
    fs.writeFileSync(path.join(configHome, CONFIG_FILENAME), "{}\n", "utf-8");
    expect(resolveEasyConfigPath(env)).toBe(path.join(stateDir, CONFIG_FILENAME));
  });

  it("the state override is read trimmed and ~-expanded", () => {
    const { env, home } = k8s();
    expect(resolveEasyStateDir({ ...env, EASY_STATE_DIR: "  ~/state  " })).toBe(path.join(home, "state"));
  });
});

describe("canon paths: the effective home", () => {
  it("EASY_HOME moves the config home, and with it the default state dir", () => {
    const { env } = bareMetal();
    const scoped = makeTempRoot();
    // An existing install under the scoped home: this pin is about the
    // override relocating resolution. The barren-home answer is ~/.easy
    // since the fresh-default flip, pinned in dual-names.
    fs.mkdirSync(path.join(scoped, ".openclaw"), { recursive: true });
    const scopedEnv = { ...env, EASY_HOME: scoped } as NodeJS.ProcessEnv;
    expect(resolveEasyConfigHome(scopedEnv)).toBe(path.join(scoped, ".openclaw"));
    expect(resolveEasyStateDir(scopedEnv)).toBe(path.join(scoped, ".openclaw"));
  });

  it("the process-env conveniences join under the same roots", () => {
    const { home, configHome } = bareMetal();
    const savedHome = process.env.HOME;
    const savedState = process.env.EASY_STATE_DIR;
    const savedEasyHome = process.env.EASY_HOME;
    process.env.HOME = home;
    delete process.env.EASY_STATE_DIR;
    delete process.env.EASY_HOME;
    try {
      expect(easyStatePath("jobs", "orchestration.db")).toBe(path.join(configHome, "jobs", "orchestration.db"));
      expect(easyConfigHomePath("skills", "x", "SKILL.md")).toBe(path.join(configHome, "skills", "x", "SKILL.md"));
    } finally {
      process.env.HOME = savedHome;
      if (savedState === undefined) {
        delete process.env.EASY_STATE_DIR;
      } else {
        process.env.EASY_STATE_DIR = savedState;
      }
      if (savedEasyHome === undefined) {
        delete process.env.EASY_HOME;
      } else {
        process.env.EASY_HOME = savedEasyHome;
      }
    }
  });
});

describe("canon paths: the old homes give the canon's answer", () => {
  it("the config-location fact is imported, not restated", () => {
    for (const layout of [bareMetal(), k8s()]) {
      expect(resolveEasyStateDir(layout.env)).toBe(resolveStateDir(layout.env));
      expect(resolveEasyConfigPath(layout.env)).toBe(resolveCanonicalConfigPath(layout.env));
      expect(gatewayPaths.resolveStateDir(layout.env)).toBe(resolveEasyStateDir(layout.env));
    }
  });

  it("the gateway's three config-path answers coincide on both Easy layouts", () => {
    // D2 in sections/config-write-authority.md: canonical versus prefer-existing
    // (legacy filenames and dirs included). With `<stateDir>/openclaw.json`
    // present and no legacy files, which is every Easy host, they are one path.
    for (const layout of [bareMetal(), k8s()]) {
      const stateDir = resolveEasyStateDir(layout.env);
      fs.writeFileSync(path.join(stateDir, CONFIG_FILENAME), "{}\n", "utf-8");
      const canon = resolveEasyConfigPath(layout.env);
      expect(resolveConfigPathCandidate(layout.env)).toBe(canon);
      expect(resolveConfigPath(layout.env)).toBe(canon);
    }
  });

  it("agent-files' agents dir is the canon's", () => {
    for (const layout of [bareMetal(), k8s()]) {
      expect(resolveAgentsDir(layout.env)).toBe(resolveEasyAgentsDir(layout.env));
    }
  });

  it("the auth store's canonical path sits in the canon's auth dir", () => {
    expect(path.dirname(resolveCanonicalAuthStorePath())).toBe(resolveEasyCanonicalAuthDir());
  });
});

// The seam-alias contract retired with the easy-paths seam (terminal sweep):
// the canon names below are the only spellings left.

describe("canon paths: workspace state", () => {
  it("sits at <workspace>/.openclaw/workspace-state.json, wherever the workspace is", () => {
    expect(easyWorkspaceStatePath("/srv/ws/bay")).toBe(path.join("/srv/ws/bay", ".openclaw", "workspace-state.json"));
  });
});

describe("canon paths: the Fold translation", () => {
  const base = "/home/node/.openclaw/workspaces";

  function envWithBase(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    return { WORKSPACE_BASE_PATH: base, ...extra } as NodeJS.ProcessEnv;
  }

  it("without a prefix the local path is Fold's path", () => {
    expect(toFoldPath(`${base}/bay`, envWithBase())).toBe(`${base}/bay`);
    expect(toFoldPath(`${base}/bay`, envWithBase({ FOLD_WORKSPACE_PREFIX: "   " }))).toBe(`${base}/bay`);
  });

  it("with a prefix a workspace under the base is re-rooted under the prefix", () => {
    const env = envWithBase({ FOLD_WORKSPACE_PREFIX: "/data/workspaces" });
    expect(toFoldPath(`${base}/bay`, env)).toBe("/data/workspaces/bay");
    expect(toFoldPath(`${base}/bay/notes`, env)).toBe("/data/workspaces/bay/notes");
    expect(toFoldPath(base, env)).toBe("/data/workspaces");
  });

  it("the inverse maps a Fold path under the prefix back to the local workspace, and round-trips", () => {
    const env = envWithBase({ FOLD_WORKSPACE_PREFIX: "/data/workspaces" });
    expect(fromFoldPath("/data/workspaces/bay/notes", env)).toBe(`${base}/bay/notes`);
    expect(fromFoldPath("/data/workspaces", env)).toBe(base);
    for (const local of [`${base}/bay`, `${base}/bay/notes/a.md`, base]) {
      expect(fromFoldPath(toFoldPath(local, env), env), local).toBe(local);
    }
  });

  it("the inverse knows no local copy of a Fold path outside the prefix", () => {
    const env = envWithBase({ FOLD_WORKSPACE_PREFIX: "/data/workspaces" });
    expect(fromFoldPath("/data/repos/agency-agent", env)).toBeUndefined();
    expect(fromFoldPath("/data/workspacesX/bay", env)).toBeUndefined();
    expect(fromFoldPath("/data/workspaces/../repos", env)).toBeUndefined();
  });

  it("without a prefix the inverse keeps a path under the workspace base and knows none outside it", () => {
    expect(fromFoldPath(`${base}/bay`, envWithBase())).toBe(`${base}/bay`);
    expect(fromFoldPath(toFoldPath(`${base}/bay`, envWithBase()), envWithBase())).toBe(`${base}/bay`);
    expect(fromFoldPath("/data/repos/agency-agent", envWithBase())).toBeUndefined();
  });

  it("a path outside the base is returned verbatim even with a prefix", () => {
    const env = envWithBase({ FOLD_WORKSPACE_PREFIX: "/data/workspaces" });
    expect(toFoldPath("/srv/elsewhere/bay", env)).toBe("/srv/elsewhere/bay");
  });

  it("the base is WORKSPACE_BASE_PATH when set, else the conventional workspaces root", () => {
    const { env, configHome } = bareMetal();
    expect(resolveEasyWorkspaceBase(env)).toBe(path.join(configHome, WORKSPACES_DIRNAME));
    expect(resolveEasyWorkspaceBase({ ...env, WORKSPACE_BASE_PATH: "  /srv/ws  " })).toBe("/srv/ws");
    expect(resolveEasyWorkspaceBase({ ...env, WORKSPACE_BASE_PATH: "   " })).toBe(
      path.join(configHome, WORKSPACES_DIRNAME),
    );
    const workspacesRoot = path.join(configHome, WORKSPACES_DIRNAME);
    expect(
      toFoldPath(path.join(workspacesRoot, "bay"), {
        ...env,
        FOLD_WORKSPACE_PREFIX: "/data/workspaces",
      }),
    ).toBe("/data/workspaces/bay");
  });
});
