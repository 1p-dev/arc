/**
 * How a harness's ACP adapter is started: its command from its definition (`acp.command`, with the adapter's version
 * pinned there), and an environment that carries no credential of the gateway's. A shared adapter process gets only
 * that; one that is a session's own also gets the session's variables (`delivery.ts`). And what readies the harness's
 * own sign-in before a session that does not go through Arc's endpoint opens.
 */

import { harnessOwnLoginPreparation } from "../../agents/harnesses/index.js";
import {
  hasCanonicalCliCredentialFile,
  provisionCliFromCanonical,
  resolveCanonicalCliHarness,
} from "../../agents/claude-cli-provision.js";
import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import { buildAgentRuntimeBaseEnv } from "../../infra/agent-runtime-env.js";
import { splitShellArgs } from "../../utils/shell-argv.js";
import type { AcpLaunch } from "./transport.js";

/** The variable every harness process carries, so a command can tell it runs under a harness Arc started. */
const HARNESS_SHELL_ENV = { PLAYER_ONE_SHELL: "acp" } as const;

/** The adapter's command and arguments, from the definition's command line. */
export function harnessAdapterCommand(definition: HarnessDefinition): { command: string; args: string[] } {
  const words = splitShellArgs(definition.acp.command);
  const [command, ...args] = words ?? [];
  if (!command) {
    throw new Error(`${definition.displayName}'s ACP command cannot be read: ${definition.acp.command}`);
  }
  return { command, args };
}

/**
 * The adapter's launch. The base environment keeps only the non-sensitive variables an agent child may have
 * (`buildAgentRuntimeBaseEnv`, no credential by name), then the definition's compatibility flags, then the session's
 * own variables when the process is the session's.
 */
export function harnessAdapterLaunch(params: {
  definition: HarnessDefinition;
  cwd: string;
  sessionEnv?: Readonly<Record<string, string>>;
  sourceEnv?: Record<string, string | undefined>;
}): AcpLaunch {
  const { command, args } = harnessAdapterCommand(params.definition);
  return {
    command,
    args,
    cwd: params.cwd,
    env: {
      ...buildAgentRuntimeBaseEnv({ sourceEnv: params.sourceEnv ?? process.env, installationProfile: "vault-native" }),
      ...HARNESS_SHELL_ENV,
      ...params.definition.spawnEnv,
      ...params.sessionEnv,
    },
  };
}

export type HarnessLoginDeps = {
  provisionCanonical?: typeof provisionCliFromCanonical;
  hasCanonicalCredential?: typeof hasCanonicalCliCredentialFile;
};

/**
 * Readies the harness's own sign-in, for a session that does not go through Arc's endpoint: Arc's canonical account
 * projected into its home (a native login there stands in when none is connected), and whatever else its home needs
 * (`agents/harnesses/<id>.ts`). A routed session needs neither, for its whole life: its harness's own login is never
 * projected for it, after its key ended too.
 */
export async function prepareHarnessOwnLogin(definition: HarnessDefinition, deps: HarnessLoginDeps = {}): Promise<void> {
  const canonical = resolveCanonicalCliHarness(definition.id);
  if (canonical) {
    const projected = await (deps.provisionCanonical ?? provisionCliFromCanonical)(canonical);
    if (!projected.provisioned && !(deps.hasCanonicalCredential ?? hasCanonicalCliCredentialFile)(canonical)) {
      throw new Error(`${definition.displayName}'s sign-in could not be prepared (${projected.reason}).`);
    }
  }
  await harnessOwnLoginPreparation(definition.id)?.();
}
