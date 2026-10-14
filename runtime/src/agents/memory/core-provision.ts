/**
 * Core-agent default memory provisioning.
 *
 * On a fresh install, each core agent gets its own V2 memory system **inside
 * the agent's own workspace** at `<agent-ws>/memory/` (system_root), with the
 * Fold-indexed content at `<agent-ws>/memory/memory/`. The system follows the
 * neutral skeleton (`system/` + `memory/`). Engram derives the
 * useful filing structure during the first sleep instead of provisioning a
 * guessed category map.
 *
 * Idempotent — if a slug is already registered (because an upgraded install
 * already has a memory system for that agent) this module skips it. The
 * legacy `engram` slug on upgraded `main` installs is treated as a satisfied
 * provisioning slot for main; no second system is created. Because existing
 * installs skip, their memories stay at the old `workspaces/<slug>` home until
 * a later migration — only fresh provisioning uses the in-agent placement.
 */

import * as fs from "fs/promises";
import * as path from "path";
import { resolvePlayerOneWorkspacesDir } from "../../canon/paths.js";
import { loadConfig } from "../../config/config.js";
import { emitMemorySystemsUpdated } from "../../infra/domain-events/publishers.js";
import { CORE_PRIMARY_MEMORY_IDENTITIES } from "../../knowledge/memory-system-primary.js";
import {
  ensureNewMemorySpaceDirectories,
  newMemorySpaceRecallIndex,
  newMemorySpaceReadContract,
  newMemorySpaceSummary,
  newMemorySpaceWriteContract,
  newMemorySpaceZones,
} from "../../knowledge/memory-system-scaffold.js";
import {
  getMemorySystem,
  purposeFromReadme,
  registerMemorySystem,
  writeSettings,
  applySettingsToRow,
  DEFAULT_SETTINGS,
  type AccessJson,
  type MemorySystemSettings,
} from "../../knowledge/memory-systems.js";
import { getAgentWorkspacePathSync, workspaceFindByLocalPath, workspaceUpdate } from "../../workspaces/manager.js";
import { resolveAgentConfig, resolveAgentWorkspaceDir, resolveDefaultAgentId } from "../agent-scope.js";

function titleCase(s: string): string {
  if (!s) {
    return s;
  }
  return s.charAt(0).toUpperCase() + s.slice(1);
}

type Logger = { info: (msg: string) => void; warn: (msg: string) => void };

interface CoreMemorySpec {
  /** Owner agent id. Becomes the only entry in `owners` and `access.agents`. */
  ownerAgent: string;
  /** Registry slug for this memory system. Matches the workspace folder name. */
  slug: string;
  /** Body of README.md. */
  readme: string;
  /** Older slugs previously used by upgraded installs for this owner.
   *  Provisioning skips when ANY of these alternative slugs is registered,
   *  preventing duplicate memory systems on installs that already have one
   *  under the old slug. */
  legacyAltSlugs?: readonly string[];
}

const CORE_SPECS: CoreMemorySpec[] = [
  {
    ...CORE_PRIMARY_MEMORY_IDENTITIES.main,
    readme:
      "# Main's personal notebook\n\n" +
      "Private memory for the operator's main agent. It keeps durable personal, project and working context that the operator wants their assistant to recall across sessions. Internal only; never customer-facing.\n",
  },
  {
    ...CORE_PRIMARY_MEMORY_IDENTITIES.coordinator,
    readme:
      "# Coordinator memory\n\n" +
      "Private orchestration memory for the coordinator agent. It retains durable project, delegation, worker and problem-solving context across sessions. Internal only.\n",
  },
  {
    ...CORE_PRIMARY_MEMORY_IDENTITIES.general,
    readme:
      "# General worker memory\n\n" +
      "Private memory for the general worker. It retains durable task, workflow and problem-solving context learned across jobs. Internal only.\n",
  },
];

function memWorkspacePath(slug: string): string {
  // slug already carries the `<agent>-mem` shape (e.g. `coordinator-mem`).
  return path.join(resolvePlayerOneWorkspacesDir(), slug);
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function writeIfMissing(p: string, body: string): Promise<boolean> {
  if (await pathExists(p)) {
    return false;
  }
  await fs.writeFile(p, body, "utf-8");
  return true;
}

async function fixupNamedWorkspace(spec: CoreMemorySpec, log: Logger): Promise<void> {
  const workspace = memWorkspacePath(spec.slug);
  const wsName = `${titleCase(spec.ownerAgent)} Memory`;
  const wsDescription = `Memory system workspace for the ${titleCase(spec.ownerAgent)} agent.`;
  try {
    const existing = await workspaceFindByLocalPath(workspace);
    if (!existing) {
      return;
    }
    if (existing.name !== wsName || existing.description !== wsDescription) {
      await workspaceUpdate(existing.id, { name: wsName, description: wsDescription });
      log.info(`[memory-systems] core-memory: renamed named workspace ${existing.id} → "${wsName}"`);
    }
  } catch (err) {
    log.warn(`[memory-systems] core-memory: workspace name fixup failed for '${spec.slug}': ${String(err)}`);
  }
}

async function ensureSpec(spec: CoreMemorySpec, log: Logger): Promise<void> {
  // Always reconcile the named-workspace name/description in case a prior
  // boot landed lowercase strings. Runs before any early-return so existing
  // installs get fixed on the next boot.
  await fixupNamedWorkspace(spec, log);

  // Skip when already registered under the canonical slug.
  if (getMemorySystem(spec.slug)) {
    return;
  }
  // Skip when an upgrade-path slug for this owner is already registered
  // (e.g. main has the legacy `engram` slug from a v0.2.2-upgraded install,
  // or `main` from the earlier `<agent>` core-memory naming).
  for (const altSlug of spec.legacyAltSlugs ?? []) {
    if (getMemorySystem(altSlug)) {
      log.info(`[memory-systems] core-memory: ${spec.ownerAgent} already has '${altSlug}' — skipping ${spec.slug}`);
      return;
    }
  }

  // V2 placement: the agent's PRIMARY memory lives inside the agent's OWN
  // workspace at `<agent-ws>/memory` (system_root), Fold-indexed content at
  // `<agent-ws>/memory/memory/`. Resolve the agent's REGISTERED workspace path
  // (core agents like `coordinator` aren't under `workspaces/<id>`); before a
  // registration exists (early bootstrap), ask the CONFIG through the same
  // resolver the runtime uses -- and only where the config actually SAYS
  // something: an explicit per-agent workspace, or the default agent's rungs.
  // The resolver's last rung for a non-default agent ABSENT from the config is
  // the bare `<stateDir>/workspace-<id>` convention, and trusting it is how
  // coordinator's and general's Memory Spaces landed under /data/state while
  // agent provisioning registered their real workspaces under the config home
  // (image proof #2, D2; verify-61 item 4 was the same fault for main via
  // PLAYER_ONE_HOME). Refuse BY NAME instead: the caller warns per spec, and the
  // retry after provisioning has registered the workspace -- the next
  // provisioning pass or the next boot -- places it correctly. Existing
  // installs never reach here (idempotency skips above), so their memories
  // stay put.
  const agentWs =
    getAgentWorkspacePathSync(spec.ownerAgent) ??
    (() => {
      let fromConfig: string;
      try {
        const cfg = loadConfig();
        const configured = resolveAgentConfig(cfg, spec.ownerAgent)?.workspace?.trim();
        const isDefaultAgent = resolveDefaultAgentId(cfg) === spec.ownerAgent;
        if (!configured && !isDefaultAgent) {
          throw new Error("not registered and not in the config");
        }
        fromConfig = resolveAgentWorkspaceDir(cfg, spec.ownerAgent);
      } catch (err) {
        throw new Error(
          `core_memory_workspace_unresolved:${spec.ownerAgent}: no registered workspace and the config does not name one (${String(err)}); retried after provisioning registers it`,
          { cause: err },
        );
      }
      log.info(
        `[memory-systems] core-memory: ${spec.ownerAgent} has no registered workspace yet; ` +
          `provisioning at the config-resolved workspace ${fromConfig}`,
      );
      return fromConfig;
    })();
  const workspace = agentWs; // already-registered container
  const systemRoot = path.join(agentWs, "memory"); // the memory system root
  const systemDir = path.join(systemRoot, "system");
  await ensureNewMemorySpaceDirectories(systemRoot);

  // Contract files — never overwrite existing.
  const wrote: string[] = [];
  const purpose = purposeFromReadme(spec.readme);
  if (!purpose) {
    throw new Error(`core_memory_readme_purpose_missing:${spec.slug}`);
  }
  if (await writeIfMissing(path.join(systemRoot, "README.md"), spec.readme)) {
    wrote.push("README.md");
  }
  if (await writeIfMissing(path.join(systemRoot, "SUMMARY.md"), newMemorySpaceSummary(purpose))) {
    wrote.push("SUMMARY.md");
  }
  if (await writeIfMissing(path.join(systemRoot, "RECALL.md"), newMemorySpaceRecallIndex())) {
    wrote.push("RECALL.md");
  }
  if (await writeIfMissing(path.join(systemRoot, "READ.md"), newMemorySpaceReadContract(purpose))) {
    wrote.push("READ.md");
  }
  if (await writeIfMissing(path.join(systemRoot, "WRITE.md"), newMemorySpaceWriteContract())) {
    wrote.push("WRITE.md");
  }

  // access.json — owner-only by default. Operator can grant other agents
  // read or search-default later via the Memories UI.
  const access: AccessJson = {
    audience: "internal",
    owners: [spec.ownerAgent],
    agents: {
      "*": { r: false, w: false, s: false },
      [spec.ownerAgent]: { r: true, w: true, s: true },
    },
  };
  const accessPath = path.join(systemDir, "access.json");
  if (await writeIfMissing(accessPath, JSON.stringify(access, null, 2) + "\n")) {
    wrote.push("system/access.json");
  }

  // settings.json — sleep defaults plus neutral first-run structure authority.
  const settings: MemorySystemSettings = {
    sleep: { ...DEFAULT_SETTINGS.sleep },
    memory_write_skill: null,
    zones: newMemorySpaceZones(),
    space_kind: "agent",
    owner_agent_id: spec.ownerAgent,
  };
  const settingsPath = path.join(systemDir, "settings.json");
  if (!(await pathExists(settingsPath))) {
    writeSettings(systemRoot, settings);
    wrote.push("system/settings.json");
  }

  // No separate named workspace: the memory lives INSIDE the agent's own
  // (already-registered) workspace, so the Files tab resolves `system_root` as
  // a subdir of it — the same way business-brain resolves under main's
  // workspace. (Legacy installs that still have a dedicated mem workspace keep
  // it; fixupNamedWorkspace above only touches those.)

  // Register in SQLite.
  registerMemorySystem({
    slug: spec.slug,
    workspace_path: workspace,
    system_root: systemRoot,
    is_legacy_engram: false,
  });
  applySettingsToRow(spec.slug);
  emitMemorySystemsUpdated(spec.slug, { action: "create" });
  log.info(`[memory-systems] core-memory: provisioned '${spec.slug}' owner=${spec.ownerAgent} files=${wrote.length}`);

  // Best-effort: give the new memory its own Fold project so it's searchable
  // from day one (no-op when Fold isn't configured). Never blocks provisioning.
  try {
    const { attachFoldToMemorySystem } = await import("../../knowledge/fold-manager.js");
    const project = await attachFoldToMemorySystem(spec.slug);
    if (project) {
      log.info(
        `[memory-systems] core-memory: attached Fold project '${project.slug}' (${project.id}) to '${spec.slug}'`,
      );
    }
  } catch (err) {
    log.warn(`[memory-systems] core-memory: Fold attach failed for '${spec.slug}' (non-fatal): ${String(err)}`);
  }
}

/**
 * Provision default memory systems for the core team. Idempotent — safe to
 * call on every boot. Skips owners that already have a registered system
 * (canonical slug or legacy alternative).
 */
export async function provisionCoreAgentMemory(log: Logger): Promise<void> {
  for (const spec of CORE_SPECS) {
    try {
      await ensureSpec(spec, log);
    } catch (err) {
      log.warn(`[memory-systems] core-memory: failed to provision '${spec.slug}': ${String(err)}`);
    }
  }
}
