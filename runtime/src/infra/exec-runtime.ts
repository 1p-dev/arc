/**
 * The runtime an agent-authored command runs in: the gateway process itself.
 *
 * Every unsandboxed command -- ordinary exec, a Vault-backed command, a coding
 * harness session, an MCP child -- is spawned by the gateway as the user the
 * gateway runs as (the node user on a tenant). There is no second OS identity,
 * no loopback SSH hop and no per-agent home: Vault keeps secrets out of agents in general use and is not a
 * boundary against an agent that goes looking. Sandboxed agents keep their
 * jail; that is `agents/sandbox/*` and not this module.
 *
 * What this module still owns is the identity the Vault broker validates. The
 * broker serves a data-socket peer only when its uid equals the uid the
 * session was registered for, so a session is registered for the gateway's
 * own uid and the launcher connects as that uid. `augmentEnvironment` is where
 * a caller injects the broker capability (or a gateway capability) into the
 * child's environment, and it is called only once the identity is known.
 */

export type ExecRuntimeShell = {
  command: string;
  args: string[];
};

export type GatewayRuntimeIdentity = {
  /** `uid:<n>`, the form the Vault broker and its bindings carry. */
  runtimeIdentity: string;
  runtimeUid: number;
};

export type AgentExecRuntimeAugmentContext = {
  env: Record<string, string>;
  runtimeIdentity: string;
  runtimeUid: number;
};

export type PrepareAgentExecRuntimeParams = {
  command: string;
  workdir: string;
  env: Record<string, string>;
  usePty: boolean;
  /** The program that runs `command` as its last argument: the shell, or a launcher such as `player-one-vault use -- <shell>`. */
  shell: ExecRuntimeShell;
  platform?: NodeJS.Platform;
  /** Test seam for the process uid. */
  getuid?: () => number | undefined;
  /**
   * Inject authority that only the child may hold (a broker session capability,
   * a gateway capability) into the environment. Called with the gateway's
   * identity, and refused where there is none, because that authority is bound
   * to a uid the broker will check.
   */
  augmentEnvironment?: (input: AgentExecRuntimeAugmentContext) => Promise<Record<string, string>>;
};

export type PreparedAgentExecRuntime = {
  command: string;
  /** Exact spawn argv: the shell or launcher, then the command as one argument. */
  argv: string[];
  workdir: string;
  env: Record<string, string>;
  usePty: boolean;
  runtimeIdentity: string | undefined;
  runtimeUid: number | undefined;
};

type IdentityOptions = {
  platform?: NodeJS.Platform;
  getuid?: () => number | undefined;
};

function currentUid(): number | undefined {
  return process.getuid?.();
}

/**
 * The gateway's own runtime identity on Linux; undefined elsewhere, and
 * undefined for root, which the broker refuses as a peer.
 */
export function resolveGatewayRuntimeIdentity(options: IdentityOptions = {}): GatewayRuntimeIdentity | undefined {
  const platform = options.platform ?? process.platform;
  if (platform !== "linux") {
    return undefined;
  }
  const uid = (options.getuid ?? currentUid)();
  if (uid === undefined || !Number.isSafeInteger(uid) || uid < 1) {
    return undefined;
  }
  return { runtimeIdentity: `uid:${uid}`, runtimeUid: uid };
}

export function describeMissingRuntimeIdentity(options: IdentityOptions = {}): string {
  const platform = options.platform ?? process.platform;
  if (platform !== "linux") {
    return `the gateway has no runtime identity on ${platform}`;
  }
  return "the gateway runs as root, which the Vault broker refuses";
}

/** The identity, or a refusal naming what needed it. */
export function requireGatewayRuntimeIdentity(purpose: string, options: IdentityOptions = {}): GatewayRuntimeIdentity {
  const identity = resolveGatewayRuntimeIdentity(options);
  if (!identity) {
    throw new Error(`${purpose} is unavailable: ${describeMissingRuntimeIdentity(options)}`);
  }
  return identity;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/** Render an argv as one shell command that replaces the shell running it. */
export function renderExecArgv(argv: readonly string[]): string {
  return `exec ${argv.map(shellQuote).join(" ")}`;
}

/**
 * Prepare a command to run as the gateway user in `workdir`.
 *
 * The command stays one argument to the requested shell or launcher and is
 * never interpolated. The environment is the caller's, plus whatever
 * `augmentEnvironment` adds once the identity is known.
 */
export async function prepareAgentExecRuntime(
  params: PrepareAgentExecRuntimeParams,
): Promise<PreparedAgentExecRuntime> {
  const identity = resolveGatewayRuntimeIdentity(params);
  let env: Record<string, string> = { ...params.env };
  if (params.augmentEnvironment) {
    if (!identity) {
      throw new Error(
        `Agent command execution needs the gateway's runtime identity, and ${describeMissingRuntimeIdentity(params)}; a Vault-backed or capability-bearing command cannot run here`,
      );
    }
    env = await params.augmentEnvironment({
      env,
      runtimeIdentity: identity.runtimeIdentity,
      runtimeUid: identity.runtimeUid,
    });
  }
  return {
    command: params.command,
    argv: [params.shell.command, ...params.shell.args, params.command],
    workdir: params.workdir,
    env,
    usePty: params.usePty,
    runtimeIdentity: identity?.runtimeIdentity,
    runtimeUid: identity?.runtimeUid,
  };
}
