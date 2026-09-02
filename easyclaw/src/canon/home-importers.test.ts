import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { EASY_HOME_ENV, EASY_STATE_DIR_ENV, requireEasyEnvAlias } from "./env-names.js";
import { resolveDefaultAgentWorkspaceDir } from "../agents/workspace.js";
import { resolveCredentialLayout } from "../config/credential-paths.js";
import { resolveSessionTranscriptCandidates } from "../gateway/session-utils.fs.js";
import { resolveDefaultDiskTargets } from "../infra/resource-disk.js";
import { resolveConfigDir } from "../utils.js";
import { easyConfigHomeUnder, resolveEasyConfigHome } from "./paths.js";

/**
 * The gateway's own restatements of the config home are IMPORTERS.
 *
 * Five places used to build `<home>/.openclaw/...` by hand. Each one is now a
 * caller of the canon, and each case below pins the answer they must give --
 * on both layouts, and with the effective home moved, which is the axis a
 * hand-built path gets wrong. They are deliberately near-tautological: their
 * job is to fail the moment someone writes the literal again, and the source
 * guard at the bottom catches the same mistake from the other side.
 *
 * The canon is `canon/paths.ts` (`resolveEasyConfigHome`, `easyConfigHomeUnder`).
 * A path check that passes on mai proves nothing about a tenant, which is why
 * every case runs with the state dir both merged into the config home (bare
 * metal) and split away from it (k8s).
 */

const tempDirs: string[] = [];

function makeHome(dirs: string[] = [".openclaw"]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "canon-home-importers-"));
  tempDirs.push(root);
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  for (const dir of dirs) {
    fs.mkdirSync(path.join(home, dir), { recursive: true });
  }
  return home;
}

/** The env of each layout, with the effective home under our control. */
function layouts(home: string): Array<{ name: string; env: NodeJS.ProcessEnv }> {
  const stateDir = path.join(path.dirname(home), "data", "state");
  fs.mkdirSync(stateDir, { recursive: true });
  return [
    { name: "bare metal", env: { HOME: home } as NodeJS.ProcessEnv },
    { name: "k8s", env: { HOME: home, EASY_STATE_DIR: stateDir } as NodeJS.ProcessEnv },
  ];
}

/** Run a body with process.env replaced, restoring exactly what was there. */
function withProcessEnv(env: NodeJS.ProcessEnv, body: () => void): void {
  const saved = new Map<string, string | undefined>();
  // Both spellings of each pair, composed from the canon so the list stays
  // dual without a legacy literal.
  const keys = [
    "HOME",
    EASY_HOME_ENV.easy,
    EASY_HOME_ENV.legacy,
    EASY_STATE_DIR_ENV.easy,
    EASY_STATE_DIR_ENV.legacy,
    requireEasyEnvAlias("EASY_PROFILE").easy,
    requireEasyEnvAlias("EASY_PROFILE").legacy,
  ];
  for (const key of keys) {
    saved.set(key, process.env[key]);
    const value = env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    body();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("the default agent workspace hangs off the canon's config home", () => {
  it("agrees with the canon on both layouts", () => {
    const home = makeHome();
    for (const layout of layouts(home)) {
      expect(`${layout.name}: ${resolveDefaultAgentWorkspaceDir(layout.env)}`).toBe(
        `${layout.name}: ${path.join(resolveEasyConfigHome(layout.env), "workspace")}`,
      );
    }
  });

  it("follows the effective home, and keeps the profile suffix", () => {
    const scoped = makeHome();
    const env = { HOME: makeHome(), EASY_HOME: scoped } as NodeJS.ProcessEnv;
    const configHome = resolveEasyConfigHome(env);
    expect(configHome).toBe(path.join(scoped, ".openclaw"));
    expect(resolveDefaultAgentWorkspaceDir(env)).toBe(path.join(configHome, "workspace"));
    expect(resolveDefaultAgentWorkspaceDir({ ...env, EASY_PROFILE: "work" })).toBe(
      path.join(configHome, "workspace-work"),
    );
    expect(resolveDefaultAgentWorkspaceDir({ ...env, EASY_PROFILE: "  Default " })).toBe(
      path.join(configHome, "workspace"),
    );
  });
});

describe("the disk sampler measures the canon's config home", () => {
  it("its workspace roots sit under the canon's config home, on both layouts", () => {
    const home = makeHome();
    for (const layout of layouts(home)) {
      withProcessEnv(layout.env, () => {
        const configHome = resolveEasyConfigHome();
        const workspaceRoots = resolveDefaultDiskTargets()
          .filter((target) => target.label === "workspace")
          .map((target) => target.path);
        expect(`${layout.name}: ${workspaceRoots.join(",")}`).toBe(
          `${layout.name}: ${[
            path.join(configHome, "workspace"),
            path.join(configHome, "workspaces"),
          ].join(",")}`,
        );
      });
    }
  });

  it("follows the effective home", () => {
    const scoped = makeHome();
    withProcessEnv({ HOME: makeHome(), EASY_HOME: scoped }, () => {
      const roots = resolveDefaultDiskTargets()
        .filter((target) => target.label === "workspace")
        .map((target) => target.path);
      expect(roots).toContain(path.join(scoped, ".openclaw", "workspace"));
    });
  });
});

describe("resolveConfigDir is the canon's config home, plus the state override", () => {
  it("agrees with the canon on both layouts", () => {
    const home = makeHome();
    for (const layout of layouts(home)) {
      const expected = layout.env.EASY_STATE_DIR
        ? path.resolve(layout.env.EASY_STATE_DIR)
        : resolveEasyConfigHome(layout.env);
      expect(`${layout.name}: ${resolveConfigDir(layout.env)}`).toBe(
        `${layout.name}: ${expected}`,
      );
    }
  });

  it("follows the effective home, and takes the Easy state override too", () => {
    const scoped = makeHome();
    const env = { HOME: makeHome(), EASY_HOME: scoped } as NodeJS.ProcessEnv;
    expect(resolveConfigDir(env)).toBe(path.join(scoped, ".openclaw"));
    const override = path.join(scoped, "state");
    expect(resolveConfigDir({ ...env, EASY_STATE_DIR: override })).toBe(override);
    expect(resolveConfigDir({ ...env, EASY_STATE_DIR: override })).toBe(override);
  });

  it("KNOWN DIVERGENCE from the state dir: it never answers a legacy tree", () => {
    // `resolveStateDir` falls back to an existing `~/.clawdbot`; this one does
    // not, and never did. On every Easy host neither exists, so the two agree.
    // Closing the gap is a behaviour change on a legacy install and belongs
    // with R2's legacy-shape table, not with a collapse onto the canon.
    const home = makeHome([".clawdbot"]);
    const env = { HOME: home } as NodeJS.ProcessEnv;
    // With only a legacy tree present it answers the fresh-install default
    // (~/.easy since the amended 1.1 ruling) -- never the legacy tree.
    expect(resolveConfigDir(env)).toBe(path.join(home, ".easy"));
  });
});

describe("the legacy credentials root hangs off the canon's config home", () => {
  it("uses the home it is handed, not the environment's", () => {
    const handed = makeHome();
    const env = {
      HOME: makeHome(),
      EASY_HOME: makeHome(),
      // The legacy twin, composed from the canon pair: the handed home must
      // outrank BOTH spellings.
      [EASY_HOME_ENV.legacy]: makeHome(),
    } as NodeJS.ProcessEnv;
    const layout = resolveCredentialLayout({ env, legacyHomeDir: handed });
    expect(layout.legacyHomeCredentialsDir).toBe(
      path.join(easyConfigHomeUnder(handed), "credentials"),
    );
    expect(layout.legacyHomeCredentialsDir.startsWith(handed)).toBe(true);
  });

  it("falls back to the effective home, on both layouts", () => {
    const home = makeHome();
    for (const layout of layouts(home)) {
      const resolved = resolveCredentialLayout({ env: layout.env });
      expect(`${layout.name}: ${resolved.legacyHomeCredentialsDir}`).toBe(
        `${layout.name}: ${path.join(resolveEasyConfigHome(layout.env), "credentials")}`,
      );
    }
  });
});

describe("the legacy sessions dir hangs off the canon's config home", () => {
  it("is among the transcript candidates, on both layouts", () => {
    const home = makeHome();
    for (const layout of layouts(home)) {
      withProcessEnv(layout.env, () => {
        const candidates = resolveSessionTranscriptCandidates("abc123", undefined);
        expect(`${layout.name}: ${candidates.join("|")}`).toContain(
          path.join(resolveEasyConfigHome(), "sessions"),
        );
      });
    }
  });

  it("follows the effective home", () => {
    const scoped = makeHome();
    withProcessEnv({ HOME: makeHome(), EASY_HOME: scoped }, () => {
      const candidates = resolveSessionTranscriptCandidates("abc123", undefined);
      expect(candidates.join("|")).toContain(path.join(scoped, ".openclaw", "sessions"));
    });
  });
});

describe("none of the five builds the config home by hand any more", () => {
  const files = [
    "agents/workspace.ts",
    "config/credential-paths.ts",
    "gateway/session-archive.fs.ts",
    "gateway/session-utils.fs.ts",
    "infra/resource-disk.ts",
    "utils.ts",
  ];

  it("carries no quoted `.openclaw` literal", () => {
    for (const file of files) {
      const source = fs.readFileSync(
        fileURLToPath(new URL(`../${file}`, import.meta.url)),
        "utf8",
      );
      // Prose in a comment may still name the directory; a string literal is
      // the thing that resolves a path, and that must come from the canon.
      expect(`${file}: ${/["'`]\.openclaw["'`]/u.test(source)}`).toBe(`${file}: false`);
    }
  });
});
