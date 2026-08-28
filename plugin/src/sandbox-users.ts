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
 * globalThis-gated so the ~6 plugin register() contexts fire it once per
 * process. Cheap no-op when the user already exists (bare metal): useradd is
 * skipped, the identity key in ~/.openclaw/sandbox-keys (PVC) is REUSED --
 * never regenerated -- so the identityFile configured in openclaw.json stays
 * valid across re-provisions.
 *
 * Deliberately NOT here: share mounts (the bind-mount transport is retired --
 * shares are pure DB grants served by sandbox_search_get_file, nothing to
 * reconcile; see sandbox-workspaces.ts) and the --admin sudoers rule (admin
 * jails exist only on bare-metal dev hosts, where users persist anyway).
 */
import { execFile as execFileCb } from "child_process";
import { promisify } from "util";
import * as fs from "fs/promises";

import { composeAgentsIntoConfig } from "openclaw/plugin-sdk/easy-config";
import { getConfigPath } from "openclaw/plugin-sdk/easy-paths";

const execFile = promisify(execFileCb);

const SANDBOX_AGENT_CLI = "/usr/local/bin/sandbox-agent";

type AgentEntry = {
  id?: string;
  sandbox?: { mode?: string };
};

/** Sandboxed agent ids from agents.list (mode set and not "off"). */
async function listSandboxedAgentIds(): Promise<string[]> {
  const raw = await fs.readFile(getConfigPath(), "utf-8");
  const config = composeAgentsIntoConfig(JSON.parse(raw));
  const list: AgentEntry[] = Array.isArray(config?.agents?.list) ? config.agents.list : [];
  return list
    .filter((a) => typeof a?.id === "string" && a.sandbox && a.sandbox.mode !== "off")
    .map((a) => a.id as string);
}

declare global {
  // eslint-disable-next-line no-var
  var __ocSandboxUsersReconciled: boolean | undefined;
}

/**
 * Ensure every sandboxed agent's jail user exists. Best-effort: a failure on
 * one agent is logged and the sweep continues -- boot must never block on
 * this. No-ops (fast) when the CLI isn't installed (host never provisioned a
 * sandbox) or there are no sandboxed agents.
 */
export async function reconcileSandboxUsersOnStartup(
  logger: { info: (m: string) => void; warn: (m: string) => void },
): Promise<void> {
  if (globalThis.__ocSandboxUsersReconciled) return;
  globalThis.__ocSandboxUsersReconciled = true;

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

  let ensured = 0;
  for (const agentId of agentIds) {
    try {
      // Idempotent: existing user/home/keys are kept, missing artifacts are
      // recreated. --no-register leaves openclaw.json alone (it is already
      // the source we read the agent from).
      await execFile(
        "sudo",
        ["-n", SANDBOX_AGENT_CLI, "agent", "create", agentId, "--no-register"],
        { timeout: 60_000 },
      );
      ensured++;
    } catch (err) {
      logger.warn(`sandbox-users: re-provision failed for agent=${agentId}: ${String(err)}`);
    }
  }
  logger.info(`sandbox-users: ensured jail users for ${ensured}/${agentIds.length} sandboxed agent(s)`);
}
