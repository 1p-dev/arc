/**
 * Where one instance keeps things, and the environment that tells it so.
 *
 * Nothing here spells a path. The fixture sets the two roots an instance is
 * given -- `PLAYER_ONE_HOME` and `PLAYER_ONE_STATE_DIR` -- and then asks
 * `src/canon/paths.ts` for the config file, the config home and the workspaces
 * root of THAT environment. The child answers the same question with the same
 * code, so the two cannot drift, and a test can assert on a path without
 * knowing how it is built.
 *
 * The state dir is put OUTSIDE the config home on purpose. That is the k8s
 * shape (`/data/state` beside `~/.1p`), and on the default layout the two
 * coincide, so a pair that let them coincide would prove isolation only where
 * the difference cannot show.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { requirePlayerOneEnvAlias } from "../../src/canon/env-names.js";
import {
  resolvePlayerOneConfigHome,
  resolvePlayerOneConfigPath,
  resolvePlayerOneStateDir,
  resolvePlayerOneWorkspacesDir,
} from "../../src/canon/paths.js";

/** Both spellings, from the canon, so a rename cannot leave one behind. */
const FAST_TEST_ALIAS = requirePlayerOneEnvAlias("PLAYER_ONE_TEST_FAST");

export type InstanceRoots = {
  homeDir: string;
  stateDir: string;
  configHome: string;
  configPath: string;
  workspacesDir: string;
  /** This instance's own gateway log, off the shared `/tmp/player-one` one. */
  logPath: string;
  tmpDir: string;
  /** The child's environment: what the canon was asked about. */
  env: NodeJS.ProcessEnv;
};

/**
 * A fresh temp home, and the environment a child booted against it will read.
 *
 * ## The two boot modes, and why `VITEST` decides both things
 *
 * `canon/test-gateway-mode.ts` grants the minimal boot only to a process that
 * looks like a test run (`isVitestRun`), so a minimal-boot child is given
 * `VITEST=1` and skips about forty side systems it does not need.
 *
 * The same marker has a second effect nobody would guess from its name:
 * `config/sessions/sessions-db.ts:114-122` returns `":memory:"` for the session
 * store whenever `VITEST` is set. A minimal-boot instance therefore has no
 * `sessions.db` on disk at all, and its session store dies with the process
 * while its transcripts, being files, survive.
 *
 * So `boot: "full"` does not set `PLAYER_ONE_TEST_MINIMAL_GATEWAY=0` and leave the
 * marker in place -- that would buy the slow boot and still leave the store in
 * memory. It REMOVES `VITEST`, which turns the minimal boot off through
 * `isVitestRun` and gives the child a real `<stateDir>/sessions.db` in one
 * move. The flag is still written as `"0"` so the child's environment says
 * plainly which mode it is in.
 *
 * And it removes `PLAYER_ONE_TEST_FAST` too, which is the trap. The child's
 * environment is built from the RUNNER's `process.env`, and `test/setup.ts`
 * reaches `test/test-env.ts:121`, which sets `PLAYER_ONE_TEST_FAST=1` for every
 * vitest run in this package. `sessionsDbPath()` honours that marker exactly as
 * it honours `VITEST`, so a child that inherits it keeps the in-memory store no
 * matter what else is unset -- and a standalone probe run under plain `node`,
 * where nothing sets it, works perfectly and proves nothing. A full-boot child
 * must be scrubbed of every marker the runner leaves behind, not just the
 * obvious one.
 */
export type InstanceBootMode = "minimal" | "full";

/**
 * What a caller knows about an instance before it boots.
 *
 * It exists for `PLAYER_ONE_GATEWAY_PUBLIC_URL`, which an instance has to be told
 * about ITSELF: the value is its own address, and the address is not known
 * until a port has been taken. A callback here costs nothing; setting it
 * afterwards would cost a second boot.
 */
export type InstanceEnvContext = {
  port: number;
  httpUrl: string;
  wsUrl: string;
};

export type InstanceEnv = Record<string, string> | ((context: InstanceEnvContext) => Record<string, string>);

export async function createInstanceRoots(params: {
  name: string;
  port: number;
  boot?: InstanceBootMode;
  extraEnv?: InstanceEnv;
}): Promise<InstanceRoots> {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), `player-one-a2a-${params.name}-`));
  const stateDir = path.join(homeDir, "state");
  const tmpDir = path.join(homeDir, "tmp");
  const logPath = path.join(homeDir, "gateway.log");

  const context: InstanceEnvContext = {
    port: params.port,
    httpUrl: `http://127.0.0.1:${params.port}`,
    wsUrl: `ws://127.0.0.1:${params.port}`,
  };
  const extraEnv = typeof params.extraEnv === "function" ? params.extraEnv(context) : params.extraEnv;

  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.PLAYER_ONE_CONFIG_PATH;
  delete env.PLAYER_ONE_CONFIG_PATH;
  Object.assign(env, {
    HOME: homeDir,
    PLAYER_ONE_HOME: homeDir,
    PLAYER_ONE_STATE_DIR: stateDir,
    // Anything reaching for a temp dir gets this instance's own. It does NOT
    // move the gateway log: `infra/tmp-player-one-dir.ts` hardcodes `/tmp/player-one` on
    // POSIX and never reads TMPDIR, so the log is pinned in the config instead.
    TMPDIR: tmpDir,
    PLAYER_ONE_GATEWAY_TOKEN: "",
    PLAYER_ONE_GATEWAY_PASSWORD: "",
    PLAYER_ONE_SKIP_CHANNELS: "1",
    PLAYER_ONE_SKIP_PROVIDERS: "1",
    PLAYER_ONE_SKIP_GMAIL_WATCHER: "1",
    PLAYER_ONE_SKIP_CRON: "1",
    PLAYER_ONE_SKIP_BROWSER_CONTROL_SERVER: "1",
    PLAYER_ONE_SKIP_CANVAS_HOST: "1",
    PLAYER_ONE_TEST_MINIMAL_GATEWAY: "1",
    VITEST: "1",
    // A gateway restarts itself about a minute after a first full boot --
    // provisioning and skills-sync write the config and the watcher answers a
    // `plugins` change with a restart -- and by default that RESPAWNS under a
    // fresh pid. The fixture then SIGKILLs a pid that is already gone while the
    // successor keeps the port: one orphan gateway per run at about 800 MB
    // resident, twelve of which had collected on this box before {01} found it.
    // With this set, `infra/process-respawn.ts` keeps the restart in process,
    // so the pid the fixture holds stays the pid that is running.
    PLAYER_ONE_NO_RESPAWN: "1",
    ...extraEnv,
  });

  if ((params.boot ?? "minimal") === "full") {
    // See the note above: it is removing these that turns the minimal boot off
    // AND takes the session store off `":memory:"`. The flag stays "0" for
    // readability, and `extraEnv` can still override any of it.
    delete env.VITEST;
    delete env[FAST_TEST_ALIAS.easy];
    delete env[FAST_TEST_ALIAS.legacy];
    // Not read by the canon, but a child that still advertises a worker id is
    // one sniff away from behaving like a test again.
    delete env.VITEST_WORKER_ID;
    delete env.VITEST_POOL_ID;
    env.PLAYER_ONE_TEST_MINIMAL_GATEWAY = "0";
    Object.assign(env, extraEnv);
  }

  return {
    homeDir,
    stateDir: resolvePlayerOneStateDir(env),
    configHome: resolvePlayerOneConfigHome(env),
    configPath: resolvePlayerOneConfigPath(env),
    workspacesDir: resolvePlayerOneWorkspacesDir(env),
    logPath,
    tmpDir,
    env,
  };
}

/** Write the live config at whatever path the canon named, and make its roots. */
export async function writeInstanceConfig(params: {
  roots: InstanceRoots;
  port: number;
  gatewayToken: string;
  hookToken: string;
  /** Extra top-level keys. The fixture's own are written after, so they win. */
  extra?: Record<string, unknown>;
}): Promise<void> {
  const { roots } = params;
  await fs.mkdir(path.dirname(roots.configPath), { recursive: true });
  await fs.mkdir(roots.configHome, { recursive: true });
  await fs.mkdir(roots.tmpDir, { recursive: true });
  await fs.writeFile(
    roots.configPath,
    `${JSON.stringify(
      {
        ...params.extra,
        gateway: {
          port: params.port,
          auth: { mode: "token", token: params.gatewayToken },
          controlUi: { enabled: false },
          // `hot`, and never `off`. Off stops the boot's OWN writes reaching
          // the running config, so a full boot provisions its agents on disk
          // and the live instance never learns of them -- `a2a.publish` then
          // answers `unknown_agent` for an agent that plainly exists. Found by
          // {01}. It belongs UNDER `gateway`; a sibling `reload` key is silently
          // ignored, which is how this first went in wrong.
          reload: { mode: "hot" },
        },
        hooks: { enabled: true, token: params.hookToken, path: "/hooks" },
        // Without this every instance writes to the one
        // `/tmp/easy/openclaw-<date>.log`, shared with every other test and
        // agent on the box.
        logging: { file: roots.logPath },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
}
