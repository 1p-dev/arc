/**
 * How a harness's ACP adapter is started: its command from its definition (`acp.command`, with the adapter's version
 * pinned there), and an environment that carries no credential of the gateway's. A shared adapter process gets only
 * that; one that is a session's own also gets the session's variables (`delivery.ts`).
 */

import fs from "node:fs";
import path from "node:path";
import { findHarnessCli, outdatedHarnessCliRefusal } from "../../agents/harnesses/cli-install.js";
import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import { buildAgentRuntimeBaseEnv } from "../../infra/agent-runtime-env.js";
import { splitShellArgs } from "../../utils/shell-argv.js";
import { AcpRuntimeError } from "../runtime/errors.js";
import type { AcpLaunch } from "./transport.js";

/** The CLI overrides an adapter is known to read as unset when empty; Codex's `CODEX_PATH` is not yet known. */
const EMPTY_READS_AS_UNSET: ReadonlySet<string> = new Set(["CLAUDE_CODE_EXECUTABLE"]);

/** The variable every harness process carries, so a command can tell it runs under a harness Arc started. */
const HARNESS_SHELL_ENV = { PLAYER_ONE_SHELL: "acp" } as const;

/**
 * A command Windows hands to `cmd.exe`, which parses the arguments a second time by its own rules: `cmd.exe` itself, or
 * a `.cmd` or `.bat` shim.
 */
const WINDOWS_SHELL_COMMAND = /(^|[\\/])cmd(\.exe)?$|\.(cmd|bat)$/iu;

/**
 * The adapter's command and arguments: the definition's command line and nothing else. No secret, model text or
 * person's text goes in them, since any process on the computer reads a command line (`/proc/<pid>/cmdline`, `ps`)
 * and Sidekick redacts a stream's environment, never its arguments; a session's own values go in its environment.
 */
export function harnessAdapterCommand(definition: HarnessDefinition): { command: string; args: string[] } {
  const words = splitShellArgs(definition.acp.command);
  const [command, ...args] = words ?? [];
  if (!command) {
    throw new Error(`${definition.displayName}'s ACP command cannot be read: ${definition.acp.command}`);
  }
  // The written first word too: the shell-style split reads a Windows path's backslashes as escapes.
  const written = definition.acp.command.trim().split(/\s+/u)[0] ?? "";
  if (WINDOWS_SHELL_COMMAND.test(command) || WINDOWS_SHELL_COMMAND.test(written)) {
    throw new Error(`${definition.displayName}'s ACP command must not start through cmd.exe: ${command}`);
  }
  return { command, args };
}

/**
 * The adapter's launch. The base environment keeps only the non-sensitive variables an agent child may have
 * (`buildAgentRuntimeBaseEnv`, no credential by name), then the definition's compatibility flags, then the session's
 * own variables when the process is the session's. On a paired computer (`onComputer`) there is no base: Sidekick
 * starts the process in its own environment there and adds these, and nothing of this installation's goes with it.
 */
export function harnessAdapterLaunch(params: {
  definition: HarnessDefinition;
  cwd: string;
  sessionEnv?: Readonly<Record<string, string>>;
  /** Place-side environment resolved for a paired computer (`SidekickPosixPlace.launchEnv`). */
  placeEnv?: Readonly<Record<string, string>>;
  sourceEnv?: Record<string, string | undefined>;
  onComputer?: boolean;
  /** The harness's CLI on the computer by absolute path, for a harness Arc finds there (`computer-cli.ts`). */
  computerCli?: string;
  /** The place's resolved adapter command and arguments (`place.adapterCommand` + `findCli`); defaults to `acp.command`. */
  adapter?: { command: string; args: string[] };
}): AcpLaunch {
  const { command, args } = params.adapter ?? harnessAdapterCommand(params.definition);
  const env: Record<string, string> = {
    ...(params.onComputer
      ? params.placeEnv
      : withUserLocalBinOnPath(
          withoutHarnessOptOuts(
            params.definition,
            buildAgentRuntimeBaseEnv({
              sourceEnv: params.sourceEnv ?? process.env,
              installationProfile: "vault-native",
            }),
          ),
        )),
    ...HARNESS_SHELL_ENV,
    ...params.definition.spawnEnv,
    ...params.sessionEnv,
  };
  // The adapter runs the CLI it bundles, the version its pin names. Pointed at another CLI, claude-agent-acp hands
  // that CLI its MCP servers on the command line (`--mcp-config`) instead of over stdin, where any process on the
  // machine can read a value in them (its `cliDelivery`, 0.109.0).
  const override = params.definition.acp.bundledCli?.overrideEnv;
  if (override) {
    delete env[override];
    // On a computer Sidekick starts the adapter in that computer's own environment and adds these to it, so a
    // variable deleted here would still be there: it is sent empty, which claude-agent-acp reads as unset
    // (0.109.0, `claude-cli.js`: `if (process.env.CLAUDE_CODE_EXECUTABLE)`). Security review of `arc/ha-int`
    // 60122f12a3, L12.
    if (params.onComputer && EMPTY_READS_AS_UNSET.has(override)) {
      env[override] = "";
    }
  }
  return { command: localCliCommand(params, command), args, cwd: params.cwd, env };
}

/**
 * The base environment without the harness's own reporting and connectors switches, which the image sets for every
 * process (its July opt-outs, `Dockerfile`): whether they are set is the harness's settings' alone, through the
 * session's variables (`session-facts.ts`), so a harness the operator turned reporting on for is not held off by the
 * image. Off, the default, the session sets them again.
 */
function withoutHarnessOptOuts(
  definition: Pick<HarnessDefinition, "reporting" | "connectors">,
  base: Record<string, string>,
): Record<string, string> {
  const names = [
    ...Object.keys("off" in definition.reporting ? (definition.reporting.off.env ?? {}) : {}),
    ...Object.keys(definition.connectors?.off.env ?? {}),
  ];
  const env = { ...base };
  for (const name of names) {
    delete env[name];
  }
  return env;
}

/**
 * Prepends `$HOME/.local/bin` to `PATH` on POSIX when that directory exists and is not already on `PATH`, so harness
 * child shells find user-installed tools such as `gh` even when started from a non-login service environment.
 */
function withUserLocalBinOnPath(base: Record<string, string>): Record<string, string> {
  if (process.platform === "win32") {
    return base;
  }
  const home = base.HOME;
  if (!home || !home.startsWith("/")) {
    return base;
  }
  const localBin = path.posix.join(home, ".local", "bin");
  const currentPath = base.PATH ?? "";
  if (currentPath.split(":").filter(Boolean).includes(localBin)) {
    return base;
  }
  try {
    if (!fs.statSync(localBin).isDirectory()) {
      return base;
    }
  } catch {
    return base;
  }
  return { ...base, PATH: currentPath ? `${localBin}:${currentPath}` : localBin };
}

/**
 * On this installation, a command that is the harness's own CLI starts the copy `harness_setup` checked, found the same
 * way (`findHarnessCli`): on the PATH, or where Arc installs it when no npm prefix is on the PATH (bare metal names
 * none, so an install into the state dir's tools is off the PATH there, and a bare name would fail ENOENT while the
 * check said ready; security review of lane R, L5). On a paired computer the name is that computer's to resolve,
 * except for a harness whose CLI Arc found there (`computer-cli.ts`), started by the absolute path found.
 *
 * A copy here below the definition's minimum version is refused before it starts: it would fail its first session with
 * an error that names something else (Kimi Code answers "Authentication required").
 */
function localCliCommand(
  params: {
    definition: HarnessDefinition;
    sourceEnv?: Record<string, string | undefined>;
    onComputer?: boolean;
    computerCli?: string;
  },
  command: string,
): string {
  if (command !== params.definition.install.binary) {
    return command;
  }
  if (params.onComputer) {
    return params.computerCli ?? command;
  }
  const found = findHarnessCli(params.definition, params.sourceEnv ?? process.env);
  const refusal = found ? outdatedHarnessCliRefusal(params.definition, found) : undefined;
  if (refusal) {
    throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", refusal);
  }
  return found ?? command;
}
