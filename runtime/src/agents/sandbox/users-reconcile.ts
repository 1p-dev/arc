/**
 * Boot re-provision of sandbox (jail) Linux users.
 *
 * On k8s tenants the container's writable overlay is wiped on EVERY pod roll:
 * the oc-<agentId> Unix users, their homes, /etc/ssh drop-ins and
 * authorized_keys all vanish while the agents' config entries (1p.json,
 * on the PVC) survive -- so every sandboxed agent's SSH jail is broken until
 * someone re-provisions it (hardening audit HIGH #1). This sweep closes that
 * gap: every boot, for each sandboxed agent in agents.list, re-run the
 * sandbox-agent CLI's idempotent `agent create <id> --no-register`.
 *
 * Category 1 gating (reconciliation of EPHEMERAL state): runs every boot,
 * singleton-gated so the ~6 plugin register() contexts fire it once per
 * process. Cheap no-op when the user already exists (bare metal): useradd is
 * skipped, the identity key in ~/.1p/sandbox-keys (PVC) is REUSED --
 * never regenerated -- so the identityFile configured in 1p.json stays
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
import * as fs from "fs/promises";
import { promisify } from "util";
import { resolvePlayerOneConfigPath } from "../../canon/paths.js";
import { readConfigSourceForProjection } from "../../config/io.js";
import { waitForBootWindowToClear, type BootWindowOptions, type BootWindowWait } from "../../infra/boot-window.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { isEffectiveSandboxActive } from "./sandboxed-agents.js";

const execFile = promisify(execFileCb);

const SANDBOX_AGENT_CLI = "/usr/local/bin/sandbox-agent";

type AgentEntry = {
  id?: string;
  sandbox?: { mode?: string };
};

/** Sandboxed agent ids from agents.list, by the shared classifier. */
async function listSandboxedAgentIds(): Promise<string[]> {
  // Read as the runtime reads it (JSON5, `$include`s, agent files), so the
  // sweep sees the same jailed agents the jail checks do.
  const config = readConfigSourceForProjection(resolvePlayerOneConfigPath()) as {
    agents?: { defaults?: { sandbox?: unknown }; list?: AgentEntry[] };
  };
  const defaultSandbox = config?.agents?.defaults?.sandbox;
  const list: AgentEntry[] = Array.isArray(config?.agents?.list) ? config.agents.list : [];
  return (
    list
      // Only "off" was recognised as an opt-out here, so an agent that had
      // opted out with "none" or "disabled" still had a jail user provisioned
      // for it on every boot (#649).
      .filter((a) => typeof a?.id === "string" && isEffectiveSandboxActive(a, defaultSandbox))
      .map((a) => a.id as string)
  );
}

/**
 * ONE boot gate across BOTH module graphs. The ~6 plugin `register()` contexts
 * already race to call this once per process, and once the plugin reaches this
 * module through a seam the loader evaluates it a second time -- so a per-graph
 * flag would let the sweep run twice, shelling out to `sudo` once per sandboxed
 * agent for nothing. Idempotent, so the cost is boot latency rather than
 * damage, which is exactly why it would never be noticed.
 */
const gate = resolveGlobalSingleton(Symbol.for("player-one.agents.sandbox-users-reconciled"), () => ({
  done: false,
  scheduled: false,
})) as { done: boolean; scheduled?: boolean };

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

// The wait itself is infra now (`src/infra/boot-window.ts`): flow-run
// rehydration needs the same two-phase capped wait, and a flowdown module
// importing the sandbox tree for it would be the wrong direction. Re-exported
// here because this module is where it was born and where its pins name it.
// `import` then `export`, never a bare `export ... from`: this module CALLS
// `waitForBootWindowToClear` and annotates with `BootWindowWait`, and the bare
// form re-exports without binding either name here.
export type { BootWindowOptions, BootWindowWait };
export { waitForBootWindowToClear };

/**
 * The boot call site. Waits for the boot window to clear, then sweeps. Gated
 * separately from the sweep itself so the ~6 `register()` contexts do not each
 * sit in the wait before finding the sweep already done.
 */
export async function scheduleSandboxUsersReconcileAfterBoot(
  logger: { info: (m: string) => void; warn: (m: string) => void },
  deps: SandboxUsersReconcileDeps = {},
): Promise<void> {
  if (gate.scheduled || gate.done) {
    return;
  }
  gate.scheduled = true;
  const waited = await (deps.waitForBootWindow ?? (() => waitForBootWindowToClear()))();
  await reconcileSandboxUsersOnStartup(logger, deps, waited);
}

/** The shipped `agent create` call: one sudo per sandboxed agent. */
async function ensureAgentViaCli(agentId: string): Promise<void> {
  // Idempotent: existing user, home, and keys are kept, missing artifacts are
  // recreated. --no-register leaves 1p.json alone (it is already
  // the source we read the agent from).
  await execFile("sudo", ["-n", SANDBOX_AGENT_CLI, "agent", "create", agentId, "--no-register"], { timeout: 60_000 });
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
  if (gate.done) {
    return;
  }
  gate.done = true;

  let agentIds: string[];
  try {
    agentIds = await listSandboxedAgentIds();
  } catch (err) {
    logger.warn(`sandbox-users: could not read agents.list: ${String(err)}`);
    return;
  }
  if (agentIds.length === 0) {
    return;
  }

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
  // retired sibling provisioner (runtime-principal.sh) settled the same race
  // with an exclusive flock across its whole ensure. With the CLI's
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
