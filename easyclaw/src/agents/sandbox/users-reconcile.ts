/**
 * Boot re-provision of sandbox (jail) Linux users.
 *
 * On k8s tenants the container's writable overlay is wiped on EVERY pod roll:
 * the oc-<agentId> Unix users, their homes, /etc/ssh drop-ins and
 * authorized_keys all vanish while the agents' config entries (openclaw.json,
 * on the PVC) survive -- so every sandboxed agent's SSH jail is broken until
 * someone re-provisions it (hardening audit HIGH #1). This sweep closes that
 * gap: every boot, for each sandboxed agent in agents.list, re-run the
 * sandbox-agent CLI's idempotent `agent create <id> --no-register`.
 *
 * Category 1 gating (reconciliation of EPHEMERAL state): runs every boot,
 * singleton-gated so the ~6 plugin register() contexts fire it once per
 * process. Cheap no-op when the user already exists (bare metal): useradd is
 * skipped, the identity key in ~/.openclaw/sandbox-keys (PVC) is REUSED --
 * never regenerated -- so the identityFile configured in openclaw.json stays
 * valid across re-provisions. Since #669 the CLI short-circuits that converged
 * case outright, on an OVERLAY-side artefact check, and this sweep waits for
 * the boot window to clear before it starts: it is every-boot work, but it is
 * not boot-critical work and it was inflating and being inflated by the boot it
 * overlapped.
 *
 * Deliberately NOT here: share mounts (the bind-mount transport is retired --
 * shares are pure DB grants served by sandbox_search_get_file, nothing to
 * reconcile; see sandbox-workspaces.ts) and the --admin sudoers rule (admin
 * jails exist only on bare-metal dev hosts, where users persist anyway).
 */
import { execFile as execFileCb } from "child_process";
import { promisify } from "util";
import * as fs from "fs/promises";

import { composeAgentsIntoConfig } from "../../config/mutate.js";
import { resolveEasyConfigPath } from "../../canon/paths.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { isActiveSandboxMode } from "./sandboxed-agents.js";

const execFile = promisify(execFileCb);

const SANDBOX_AGENT_CLI = "/usr/local/bin/sandbox-agent";

type AgentEntry = {
  id?: string;
  sandbox?: { mode?: string };
};

/** Sandboxed agent ids from agents.list, by the shared classifier. */
async function listSandboxedAgentIds(): Promise<string[]> {
  const raw = await fs.readFile(resolveEasyConfigPath(), "utf-8");
  const config = composeAgentsIntoConfig(JSON.parse(raw));
  const list: AgentEntry[] = Array.isArray(config?.agents?.list) ? config.agents.list : [];
  return list
    // Only "off" was recognised as an opt-out here, so an agent that had
    // opted out with "none" or "disabled" still had a jail user provisioned
    // for it on every boot (#649).
    .filter((a) => typeof a?.id === "string" && isActiveSandboxMode(a.sandbox))
    .map((a) => a.id as string);
}

/**
 * ONE boot gate across BOTH module graphs. The ~6 plugin `register()` contexts
 * already race to call this once per process, and once the plugin reaches this
 * module through a seam the loader evaluates it a second time -- so a per-graph
 * flag would let the sweep run twice, shelling out to `sudo` once per sandboxed
 * agent for nothing. Idempotent, so the cost is boot latency rather than
 * damage, which is exactly why it would never be noticed.
 */
const gate = resolveGlobalSingleton(
  Symbol.for("easy.agents.sandbox-users-reconciled"),
  () => ({ done: false, scheduled: false }),
) as { done: boolean; scheduled?: boolean };

/**
 * Reopen the gate. `vi.resetModules()` hands a test a fresh module but the SAME
 * singleton, so a suite that needs more than one sweep has to say so. Not on
 * any seam; test-only.
 */
export function resetSandboxUsersGateForTests(): void {
  gate.done = false;
  gate.scheduled = false;
}

export type SandboxUsersReconcileDeps = {
  /** One `agent create` call. Injected so a pin can drive the loop without sudo. */
  ensureAgent?: (agentId: string) => Promise<void>;
  /** Replaces the wait in front of the sweep. */
  waitForBootWindow?: () => Promise<BootWindowWait>;
};

export type BootWindowWait = { waitedMs: number; reason: string };

/** Poll/probe knobs; only the pins pass them. */
export type BootWindowOptions = {
  readyPollMs?: number;
  readyCapMs?: number;
  lagProbeMs?: number;
  lagCeilingMs?: number;
  quietSamples?: number;
  idleCapMs?: number;
  isReady?: () => boolean;
};

function sleepUnref(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    // Never hold a process open for this. The sweep is best-effort work on a
    // gateway that is already serving; a CLI process that happens to evaluate
    // this module must still be able to exit.
    (t as unknown as { unref?: () => void }).unref?.();
  });
}

/**
 * Hold the sweep out of the boot window.
 *
 * The work is legitimately asynchronous but it is not free, and it competed
 * with boot: each `agent create` is awaited on the event loop, so its
 * completion is delivered behind whatever else boot is doing. That is why the
 * span reads longer on heavier builds at a CONSTANT agent count (#669: 7.0 ->
 * 8.5 -> 9.0s for the same two agents) -- `bootTime` records WALL, and the
 * wall of an awaited subprocess during boot is mostly other people's work.
 *
 * Two bounded phases: wait for the gateway to report ready, then wait for the
 * event loop to go quiet. BOTH are capped, and the sweep runs when a cap
 * expires. The cap is the safety property, not a fallback: after a pod roll
 * every sandboxed agent's jail is dead until this runs, so a wait that could
 * become indefinite would be worse than the overlap it removes.
 */
export async function waitForBootWindowToClear(
  opts: BootWindowOptions = {},
): Promise<BootWindowWait> {
  const readyPollMs = opts.readyPollMs ?? 250;
  const readyCapMs = opts.readyCapMs ?? 60_000;
  const lagProbeMs = opts.lagProbeMs ?? 50;
  const lagCeilingMs = opts.lagCeilingMs ?? 150;
  const quietSamples = opts.quietSamples ?? 2;
  const idleCapMs = opts.idleCapMs ?? 15_000;
  // `__gatewayReady` is the flag gateway-warmup.ts sets on the ready
  // transition. Read off globalThis rather than imported: this module is
  // evaluated in the plugin loader's second graph too, and the flag is
  // process-global by construction.
  const isReady =
    opts.isReady ?? (() => (globalThis as Record<string, unknown>).__gatewayReady === true);

  const startedAt = Date.now();
  let reason = "ready";
  while (!isReady()) {
    if (Date.now() - startedAt >= readyCapMs) {
      reason = "ready-cap";
      break;
    }
    await sleepUnref(readyPollMs);
  }

  const idleStartedAt = Date.now();
  let quiet = 0;
  while (quiet < quietSamples) {
    if (Date.now() - idleStartedAt >= idleCapMs) {
      reason = reason === "ready" ? "idle-cap" : reason;
      break;
    }
    const probeStartedAt = Date.now();
    await sleepUnref(lagProbeMs);
    const lag = Date.now() - probeStartedAt - lagProbeMs;
    // A run of quiet samples, not one: a single quiet tick between two heavy
    // boot tasks says nothing.
    quiet = lag <= lagCeilingMs ? quiet + 1 : 0;
  }

  return { waitedMs: Date.now() - startedAt, reason };
}

/**
 * The boot call site. Waits for the boot window to clear, then sweeps. Gated
 * separately from the sweep itself so the ~6 `register()` contexts do not each
 * sit in the wait before finding the sweep already done.
 */
export async function scheduleSandboxUsersReconcileAfterBoot(
  logger: { info: (m: string) => void; warn: (m: string) => void },
  deps: SandboxUsersReconcileDeps = {},
): Promise<void> {
  if (gate.scheduled || gate.done) return;
  gate.scheduled = true;
  const waited = await (deps.waitForBootWindow ?? (() => waitForBootWindowToClear()))();
  await reconcileSandboxUsersOnStartup(logger, deps, waited);
}

/** The shipped `agent create` call: one sudo per sandboxed agent. */
async function ensureAgentViaCli(agentId: string): Promise<void> {
  // Idempotent: existing user/home/keys are kept, missing artifacts are
  // recreated. --no-register leaves openclaw.json alone (it is already
  // the source we read the agent from).
  await execFile(
    "sudo",
    ["-n", SANDBOX_AGENT_CLI, "agent", "create", agentId, "--no-register"],
    { timeout: 60_000 },
  );
}

/**
 * Ensure every sandboxed agent's jail user exists. Best-effort: a failure on
 * one agent is logged and the sweep continues -- boot must never block on
 * this. No-ops (fast) when the CLI isn't installed (host never provisioned a
 * sandbox) or there are no sandboxed agents.
 */
export async function reconcileSandboxUsersOnStartup(
  logger: { info: (m: string) => void; warn: (m: string) => void },
  deps: SandboxUsersReconcileDeps = {},
  waited?: BootWindowWait,
): Promise<void> {
  if (gate.done) return;
  gate.done = true;

  let agentIds: string[];
  try {
    agentIds = await listSandboxedAgentIds();
  } catch (err) {
    logger.warn(`sandbox-users: could not read agents.list: ${String(err)}`);
    return;
  }
  if (agentIds.length === 0) return;

  try {
    await fs.access(SANDBOX_AGENT_CLI);
  } catch {
    logger.warn(
      `sandbox-users: ${agentIds.length} sandboxed agent(s) configured but ${SANDBOX_AGENT_CLI} is not installed -- their jails cannot be provisioned on this host`,
    );
    return;
  }

  const ensureAgent = deps.ensureAgent ?? ensureAgentViaCli;
  const startedAt = Date.now();
  let ensured = 0;
  // SERIAL, deliberately (#669). Running these concurrently is a ~2x on paper
  // and unsafe in practice: `agent create` calls useradd, which takes the
  // shadow-utils lock on /etc/passwd (concurrent callers retry-then-fail rather
  // than queue), and it writes an sshd drop-in, runs `sshd -t` and reloads the
  // ONE listener. `sshd -t` validates every drop-in in the directory, and a
  // failing test makes the caller delete ITS OWN drop-in and die
  // ("rolled back") -- so a second create part-way through its non-atomic
  // write can make the first tear down a jail it had just provisioned, which
  // is precisely the dead-jail regression this sweep exists to prevent. The
  // sibling provisioner already settled this: runtime-principal.sh's
  // cmd_ensure holds an exclusive flock across its whole body. With the CLI's
  // fast path the converged case is near-free anyway, so the only case
  // concurrency would help is the post-roll one, and that is the case where
  // the contention is real. Revisit only behind an flock IN the CLI.
  for (const agentId of agentIds) {
    try {
      await ensureAgent(agentId);
      ensured++;
    } catch (err) {
      logger.warn(`sandbox-users: re-provision failed for agent=${agentId}: ${String(err)}`);
    }
  }
  // The elapsed figure is the point of the line, not decoration: the reading
  // that opened #669 could not tell the CLI's own cost from the boot-window
  // contention it was measured under, and `deferred` names which one this was.
  const deferral = waited ? `, deferred ${waited.waitedMs}ms (${waited.reason})` : "";
  logger.info(
    `sandbox-users: ensured jail users for ${ensured}/${agentIds.length} sandboxed agent(s) in ${Date.now() - startedAt}ms${deferral}`,
  );
}
