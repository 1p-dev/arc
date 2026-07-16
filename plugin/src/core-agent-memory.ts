/**
 * Core-agent default memory provisioning.
 *
 * On a fresh install, each core agent gets its own V2 memory system **inside
 * the agent's own workspace** at `<agent-ws>/memory/` (system_root), with the
 * Fold-indexed content at `<agent-ws>/memory/memory/`. The system follows the
 * standard two-zone layout (`system/` + `memory/`) with the appropriate
 * `memory_write_skill` baked into `system/settings.json`.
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
import { getWorkspacesDir, workspaceDir } from "./openclaw-paths.js";
import {
  getMemorySystem,
  registerMemorySystem,
  writeSettings,
  applySettingsToRow,
  DEFAULT_SETTINGS,
  DEFAULT_ZONES,
  type AccessJson,
  type MemorySystemSettings,
} from "./memory-systems.js";
import { emitMemorySystemsUpdated } from "./events/publishers.js";
import { getAgentWorkspacePathSync, workspaceFindByLocalPath, workspaceUpdate } from "./tools/workspace-manager.js";
import { CORE_PRIMARY_MEMORY_IDENTITIES } from "./memory-system-primary.js";

function titleCase(s: string): string {
  if (!s) return s;
  return s.charAt(0).toUpperCase() + s.slice(1);
}

type Logger = { info: (msg: string) => void; warn: (msg: string) => void };

interface CoreMemorySpec {
  /** Owner agent id. Becomes the only entry in `owners` and `access.agents`. */
  ownerAgent: string;
  /** Registry slug for this memory system. Matches the workspace folder name. */
  slug: string;
  /** memory_write_skill stored in settings.json. */
  styleSkill: string;
  /** Concept categories scaffolded under memory/concepts/<cat>/. */
  categories: string[];
  /** Body of README.md. */
  readme: string;
  /** Body of READ.md. */
  read: string;
  /** Body of WRITE.md. Kept short — the style skill is the canonical source. */
  write: string;
  /** Older slugs previously used by upgraded installs for this owner.
   *  Provisioning skips when ANY of these alternative slugs is registered,
   *  preventing duplicate memory systems on installs that already have one
   *  under the old slug. */
  legacyAltSlugs?: readonly string[];
}

const CORE_SPECS: CoreMemorySpec[] = [
  {
    ...CORE_PRIMARY_MEMORY_IDENTITIES.main,
    styleSkill: "memory-style-personal-notebook",
    categories: ["people", "places", "projects", "preferences", "ideas"],
    readme:
      "# Main's personal notebook\n\n" +
      "Private memory for the operator's main agent. People, preferences, places, projects, ideas — anything the operator wants their assistant to recall across sessions. Internal only; never customer-facing.\n\n" +
      "Filing protocol is described by the `memory-style-personal-notebook` skill (loaded by save_memory). Local overrides live in WRITE.md.\n",
    read:
      "# READ — main's personal notebook\n\n" +
      "## Layout\n\n" +
      "- `memory/inbox/` — fast-capture notes awaiting consolidation.\n" +
      "- `memory/concepts/people/` — friends, family, contacts.\n" +
      "- `memory/concepts/places/` — locations, cafes, travel destinations.\n" +
      "- `memory/concepts/projects/` — what the operator is working on.\n" +
      "- `memory/concepts/preferences/` — tastes, defaults, biases.\n" +
      "- `memory/concepts/ideas/` — things to revisit.\n" +
      "- `memory/events/<YYYY>/<MM>/` — dated entries.\n" +
      "- `memory/library/` — saved articles, recipes, references.\n\n" +
      "Only `memory/` is Fold-indexed. `system/` is operator config and is never searched.\n\n" +
      "## Cross-link convention\n\n" +
      "`[[name]]` linking by file slug. Broken links are tolerated; sleep cleans them up.\n",
    write:
      "# WRITE — main's personal notebook\n\n" +
      "**Canonical writer protocol:** the `memory-style-personal-notebook` skill. Load it (`skills_load`) before saving — that's where the filing rules, naming conventions, voice and sleep cadence live.\n\n" +
      "Local overrides for this system: _(none yet — add here if main develops a system-specific convention.)_\n",
  },
  {
    ...CORE_PRIMARY_MEMORY_IDENTITIES.coordinator,
    styleSkill: "memory-style-agent-history",
    categories: [
      "projects",
      "workers",
      "decisions",
      "workflows",
      "problems",
    ],
    readme:
      "# Coordinator memory\n\n" +
      "Orchestration history for the coordinator agent. Tracks active projects, worker observations, common problems, and decisions made while delegating work. Internal only.\n\n" +
      "Filing protocol comes from the `memory-style-agent-history` skill.\n",
    read:
      "# READ — coordinator memory\n\n" +
      "## Layout\n\n" +
      "- `memory/inbox/` — fast-capture mid-job observations.\n" +
      "- `memory/concepts/projects/` — active and past orchestrations.\n" +
      "- `memory/concepts/workers/` — what each agent is good at, recent performance.\n" +
      "- `memory/concepts/decisions/` — why a particular delegation was made.\n" +
      "- `memory/concepts/workflows/` — repeatable orchestration patterns.\n" +
      "- `memory/concepts/problems/` — recurring failure modes, symptom + fix.\n" +
      "- `memory/events/<YYYY>/<MM>/` — dated job summaries.\n\n" +
      "Only `memory/` is Fold-indexed. `system/` is operator config and is never searched.\n",
    write:
      "# WRITE — coordinator memory\n\n" +
      "**Canonical writer protocol:** the `memory-style-agent-history` skill. Load it (`skills_load`) before saving.\n\n" +
      "Local overrides for this system: _(none yet — add here if coordinator develops a system-specific convention.)_\n",
  },
  {
    ...CORE_PRIMARY_MEMORY_IDENTITIES.general,
    styleSkill: "memory-style-agent-history",
    categories: ["tasks", "workflows", "lessons", "problems"],
    readme:
      "# General worker memory\n\n" +
      "Long-form memory for the general worker. Tracks lessons from routine tasks, common workflows, and problems hit + fixed across throwaway jobs. Internal only.\n\n" +
      "Filing protocol comes from the `memory-style-agent-history` skill.\n",
    read:
      "# READ — general worker memory\n\n" +
      "## Layout\n\n" +
      "- `memory/inbox/` — fast-capture observations.\n" +
      "- `memory/concepts/tasks/` — recurring tasks + how they go.\n" +
      "- `memory/concepts/workflows/` — repeatable steps for common requests.\n" +
      "- `memory/concepts/lessons/` — what worked, what didn't.\n" +
      "- `memory/concepts/problems/` — symptom + fix entries.\n" +
      "- `memory/events/<YYYY>/<MM>/` — dated job summaries.\n\n" +
      "Only `memory/` is Fold-indexed. `system/` is operator config and is never searched.\n",
    write:
      "# WRITE — general worker memory\n\n" +
      "**Canonical writer protocol:** the `memory-style-agent-history` skill. Load it (`skills_load`) before saving.\n\n" +
      "Local overrides for this system: _(none yet — add here if general develops a system-specific convention.)_\n",
  },
];

function memWorkspacePath(slug: string): string {
  // slug already carries the `<agent>-mem` shape (e.g. `coordinator-mem`).
  return path.join(getWorkspacesDir(), slug);
}

async function pathExists(p: string): Promise<boolean> {
  try { await fs.access(p); return true; } catch { return false; }
}

async function writeIfMissing(p: string, body: string): Promise<boolean> {
  if (await pathExists(p)) return false;
  await fs.writeFile(p, body, "utf-8");
  return true;
}

async function fixupNamedWorkspace(spec: CoreMemorySpec, log: Logger): Promise<void> {
  const workspace = memWorkspacePath(spec.slug);
  const wsName = `${titleCase(spec.ownerAgent)} Memory`;
  const wsDescription = `Memory system workspace for the ${titleCase(spec.ownerAgent)} agent (style: ${spec.styleSkill}).`;
  try {
    const existing = await workspaceFindByLocalPath(workspace);
    if (!existing) return;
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
  // (core agents like `coordinator` aren't under `workspaces/<id>`); fall back
  // to the conventional path only if it isn't registered yet. Existing installs
  // never reach here (idempotency skips above), so their memories stay put.
  const agentWs = getAgentWorkspacePathSync(spec.ownerAgent) ?? workspaceDir(spec.ownerAgent);
  const workspace = agentWs;                        // already-registered container
  const systemRoot = path.join(agentWs, "memory");  // the memory system root
  const systemDir = path.join(systemRoot, "system");
  const memoryDir = path.join(systemRoot, "memory");
  const inboxDir = path.join(memoryDir, "inbox");
  const conceptsDir = path.join(memoryDir, "concepts");
  const libraryDir = path.join(memoryDir, "library");
  const eventsDir = path.join(memoryDir, "events");
  const userDir = path.join(memoryDir, "user");

  await fs.mkdir(systemDir, { recursive: true });
  await fs.mkdir(inboxDir, { recursive: true });
  await fs.mkdir(libraryDir, { recursive: true });
  await fs.mkdir(eventsDir, { recursive: true });
  await fs.mkdir(userDir, { recursive: true });
  if (spec.categories.length > 0) {
    await fs.mkdir(conceptsDir, { recursive: true });
    for (const c of spec.categories) {
      await fs.mkdir(path.join(conceptsDir, c), { recursive: true });
    }
  }

  // Contract files — never overwrite existing.
  const wrote: string[] = [];
  if (await writeIfMissing(path.join(systemRoot, "README.md"), spec.readme)) wrote.push("README.md");
  if (await writeIfMissing(path.join(systemRoot, "READ.md"), spec.read)) wrote.push("READ.md");
  if (await writeIfMissing(path.join(systemRoot, "WRITE.md"), spec.write)) wrote.push("WRITE.md");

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

  // settings.json — sleep defaults + memory_write_skill pointing at the style skill.
  const settings: MemorySystemSettings = {
    sleep: { ...DEFAULT_SETTINGS.sleep },
    memory_write_skill: spec.styleSkill,
    zones: DEFAULT_ZONES.map((z) => ({ ...z })),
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
  log.info(
    `[memory-systems] core-memory: provisioned '${spec.slug}' owner=${spec.ownerAgent} style=${spec.styleSkill} files=${wrote.length}`,
  );

  // Best-effort: give the new memory its own Fold project so it's searchable
  // from day one (no-op when Fold isn't configured). Never blocks provisioning.
  try {
    const { attachFoldToMemorySystem } = await import("./tools/fold-manager.js");
    const project = await attachFoldToMemorySystem(spec.slug);
    if (project) log.info(`[memory-systems] core-memory: attached Fold project '${project.slug}' (${project.id}) to '${spec.slug}'`);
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
