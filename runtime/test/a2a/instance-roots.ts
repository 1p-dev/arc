/**
 * Where one instance keeps things, and the environment that tells it so.
 *
 * Nothing here spells a path. The fixture sets the two roots an instance is
 * given -- `EASY_HOME` and `EASY_STATE_DIR` -- and then asks
 * `src/canon/paths.ts` for the config file, the config home and the workspaces
 * root of THAT environment. The child answers the same question with the same
 * code, so the two cannot drift, and a test can assert on a path without
 * knowing how it is built.
 *
 * The state dir is put OUTSIDE the config home on purpose. That is the k8s
 * shape (`/data/state` beside `~/.openclaw`), and on the default layout the two
 * coincide, so a pair that let them coincide would prove isolation only where
 * the difference cannot show.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  resolveEasyConfigHome,
  resolveEasyConfigPath,
  resolveEasyStateDir,
  resolveEasyWorkspacesDir,
} from "../../src/canon/paths.js";

export type InstanceRoots = {
  homeDir: string;
  stateDir: string;
  configHome: string;
  configPath: string;
  workspacesDir: string;
  /** This instance's own gateway log, off the shared `/tmp/easy` one. */
  logPath: string;
  tmpDir: string;
  /** The child's environment: what the canon was asked about. */
  env: NodeJS.ProcessEnv;
};

/**
 * A fresh temp home, and the environment a child booted against it will read.
 *
 * `VITEST=1` is not decoration. `canon/test-gateway-mode.ts` only grants the
 * minimal boot to a process that looks like a test run, and without the minimal
 * boot the child starts about forty side systems it does not need. It has one
 * consequence worth knowing before writing a durability assertion:
 * `config/sessions/sessions-db.ts` returns `":memory:"` for the session store
 * whenever `VITEST` is set, so the SESSION STORE of these instances does not
 * survive a restart. Transcripts, agents and config do, because they are files.
 * An assertion that needs a durable session store has to give up the minimal
 * boot (`EASY_TEST_MINIMAL_GATEWAY: "0"`) and pay for a full one.
 */
export async function createInstanceRoots(params: {
  name: string;
  extraEnv?: Record<string, string>;
}): Promise<InstanceRoots> {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), `easy-a2a-${params.name}-`));
  const stateDir = path.join(homeDir, "state");
  const tmpDir = path.join(homeDir, "tmp");
  const logPath = path.join(homeDir, "gateway.log");

  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.EASY_CONFIG_PATH;
  delete env.OPENCLAW_CONFIG_PATH;
  Object.assign(env, {
    HOME: homeDir,
    EASY_HOME: homeDir,
    EASY_STATE_DIR: stateDir,
    // Anything reaching for a temp dir gets this instance's own. It does NOT
    // move the gateway log: `infra/tmp-easy-dir.ts` hardcodes `/tmp/easy` on
    // POSIX and never reads TMPDIR, so the log is pinned in the config instead.
    TMPDIR: tmpDir,
    EASY_GATEWAY_TOKEN: "",
    EASY_GATEWAY_PASSWORD: "",
    EASY_SKIP_CHANNELS: "1",
    EASY_SKIP_PROVIDERS: "1",
    EASY_SKIP_GMAIL_WATCHER: "1",
    EASY_SKIP_CRON: "1",
    EASY_SKIP_BROWSER_CONTROL_SERVER: "1",
    EASY_SKIP_CANVAS_HOST: "1",
    EASY_TEST_MINIMAL_GATEWAY: "1",
    VITEST: "1",
    ...params.extraEnv,
  });

  return {
    homeDir,
    stateDir: resolveEasyStateDir(env),
    configHome: resolveEasyConfigHome(env),
    configPath: resolveEasyConfigPath(env),
    workspacesDir: resolveEasyWorkspacesDir(env),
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
}): Promise<void> {
  const { roots } = params;
  await fs.mkdir(path.dirname(roots.configPath), { recursive: true });
  await fs.mkdir(roots.configHome, { recursive: true });
  await fs.mkdir(roots.tmpDir, { recursive: true });
  await fs.writeFile(
    roots.configPath,
    `${JSON.stringify(
      {
        gateway: {
          port: params.port,
          auth: { mode: "token", token: params.gatewayToken },
          controlUi: { enabled: false },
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
