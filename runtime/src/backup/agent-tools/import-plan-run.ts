// Planning and applying an import for an agent, through the page's own planner
// and background apply.
//
// Three things differ from the page:
//   - an agent's import always merges: this instance's own settings (the
//     `instance` part) are left out of every resolution and refused when asked
//     for, so a full backup merges into an instance in use. A later step may
//     let an agent restore a fresh instance whole: `agentAppliesInstance` is
//     the one place that decides it;
//   - an `agent` dependency the archive does not carry but this instance has
//     under the same id (the owning agent of every imported chat, `main` above
//     all) is mapped to the live one, the mapping the merge review asks the
//     operator to make by hand. Only agents: any other missing dependency the
//     agent maps explicitly, and an explicit `entityIdMap` entry always wins;
//   - an archive that says it carries secrets is refused unless its parts are
//     encrypted. The page encrypts every backup with secrets, so only a
//     hand-made archive meets the refusal, and it would otherwise write
//     credentials of its author's choosing into live rows.

import { existsSync, readFileSync } from "node:fs";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { getMemorySystem } from "../../knowledge/memory-systems.js";
import { getOrchestrationDb, sqlParams } from "../../player-one-db/orchestration-store.js";
import { getProject, listProjects } from "../../projects/store.js";
import type { TurnOrigin } from "../../sessions/message-origin.js";
import { getApplier } from "../apply.js";
import {
  checkFresh,
  hasUsableProviderCredentials,
  ownTracesFromRestoreState,
  type FreshCheckOwnTraces,
  type FreshCheckSources,
} from "../fresh-check.js";
import {
  INSTANCE_ARCHIVE_PATHS,
  INSTANCE_ENTITY_TYPE,
  type EntityTypeV7,
  type FreshCheckResult,
  type FullRestoreLeftOut,
  type ImportChatKind,
  type ImportPlanResponse,
  type ImportResolutionV7,
  type InstanceBundle,
} from "../full-contracts.js";
import { StagedArchive, safeStagingPath } from "../import-archive.js";
import {
  INSTANCE_ENTITY_KEY,
  isInstanceSingleton,
  planImportV7WithOperations,
  requirePreviewed,
  startApply,
  type StartApplyOptions,
} from "../import-background.js";
import {
  importExtractDir,
  importStagingDir,
  isImportEncrypted,
  listStagedPartPaths,
  readMasterManifest,
} from "../import-staging.js";
import type { EntityDiff } from "../import-types.js";
import { isMasterManifestV2 } from "../manifest.js";
import { isPullImport, pullSourceHost } from "../move/readers.js";
import { orphanAgentCountsByKind } from "../orphan-agent.js";
import { getImport } from "../registry.js";
import { resolveFullRestoreLeftOut } from "../restore-kept-items.js";
import { readRestoreState } from "../restore-state.js";
import { AGENT_WHOLE_BACKUP_REFUSAL, WholeBackupImportRefusal } from "../whole-backup-import.js";
import { codePointsOf, countsByKind, quoted, type ImportOrganisation, type KindCounts } from "./import-confirm-card.js";

export type AgentResolutionInput = {
  collisions?: "skip" | "overwrite";
  select?: string[];
  except?: string[];
  exceptKinds?: ImportChatKind[];
  projectIdMap?: Record<string, string>;
  entityIdMap?: Record<string, string>;
  /** A source project to the name of the new project it becomes here. */
  projectNames?: Record<string, string>;
  /** A kind of item to its own rule for one already here. */
  collisionsByType?: Record<string, string>;
};

export type AgentPlan = {
  plan: ImportPlanResponse;
  resolution: ImportResolutionV7;
  kinds: KindCounts;
  /** Non-instance items left out of the plan (by `except` or `select`), counted by entity kind (excluding chats already counted in `plan.excludedChatKinds`). */
  leftOutByKind: Record<string, number>;
  /** Planned (`create`/`overwrite`) items whose owning agent no longer exists (`orphan_agent`), counted by entity kind. */
  orphanAgentByKind: Record<string, number>;
  fullRestore: boolean;
  flowScheduleCount: number;
  activeJobCount: number;
  /** Planned scheduled tasks on a merge whose delivery channel isn't set up on this Arc. */
  missingDeliveryChannelTasks: number;
  includesSecrets: boolean;
  /** The dependencies mapped to live agents for the caller. */
  autoMapped: Record<string, string>;
  /** Where the items go and the clash rules, as the confirm card names them. */
  organisation: ImportOrganisation;
  /** Where the backup comes from: proven host for a pull, or archive's own label for uploaded parts. */
  source: { kind: "pull" | "archive"; label: string | null };
  /** True when the plan overwrites at least one built-in item on the target. */
  replacesBuiltIns: boolean;
  /** True when this import was unlocked using a Vault item on this Arc. */
  hasUnlockVaultItem: boolean;
  /** True when this import's move code came from a Vault item on this Arc. */
  hasMoveCodeVaultItem: boolean;
  /** True when a full restore will leave usable AI provider credentials on the restored Arc (always true for merges). */
  hasProviderKeys: boolean;
  /** Chats in the backup kept (not restored) during a full restore because the asking chat stays. */
  skippedCollidingChats: Array<{ sessionKey: string; name: string }>;
  /** On a full restore: every non-instance item that won't be restored, grouped by why; null on merges. */
  notRestored: FullRestoreLeftOut | null;
  /** Live freshness result when the archive carries `instance:instance`, else null. */
  fresh: FreshCheckResult | null;
  /** The trusted own-traces set used to check freshness, to pass through to apply. */
  ownTraces?: FreshCheckOwnTraces;
};

export interface AgentPlanOptions {
  /** Calling chat's session key (from trusted tool context, never from params). */
  sessionKey?: string;
  /** Test seam for live freshness reads (defaults to `checkFresh`'s live stores). */
  freshSources?: Partial<FreshCheckSources>;
  /** Explicit own-traces override (defaults to `agentOwnTraces(importId, sessionKey)`). */
  ownTraces?: FreshCheckOwnTraces;
  /** Test seam for live configured channels (defaults to `listConfiguredMessageChannels(loadConfig())`). */
  configuredChannels?: () => Promise<readonly string[]> | readonly string[];
}

/** Why an agent's import was refused before any plan: the `instance` part asked for, or a choice that cannot be made. */
export class AgentImportRefusal extends Error {
  readonly code: "instance_not_applied" | "invalid_choice";
  constructor(message: string, code: "instance_not_applied" | "invalid_choice" = "instance_not_applied") {
    super(message);
    this.name = "AgentImportRefusal";
    this.code = code;
  }
}

/** How two project names are compared: as the card shows them, case aside. */
function nameKey(name: string): string {
  return name.normalize("NFKC").trim().toLowerCase();
}

/** The longest name a new project may be given, in characters. */
export const MAX_NEW_PROJECT_NAME = 80;

function diffOfImport(importId: string): EntityDiff[] {
  const diffJson = getImport(importId)?.diffJson;
  return diffJson ? (JSON.parse(diffJson) as EntityDiff[]) : [];
}

/** The backup's projects, by source id, with their names. */
function archiveProjects(importId: string): Map<string, string> {
  const master = readMasterManifest(importStagingDir(importId));
  const projects = master && isMasterManifestV2(master) ? master.projects : [];
  return new Map(projects.map((project) => [project.sourceId, project.name]));
}

function refuse(message: string): never {
  throw new AgentImportRefusal(message, "invalid_choice");
}

const MAX_CONFLICT_DEPENDENTS = 5;

function formatConflictItem(key: string, nameOf: ReadonlyMap<string, string>): string {
  const rawName = nameOf.get(key);
  const cleanName = rawName ? quoted(rawName) : "";
  return cleanName && cleanName !== key ? `${key} ("${cleanName}")` : key;
}

function checkExcludedDependencyConflicts(
  conflicts: ReadonlyArray<{ excludedKey: string; requiredBy: string[] }>,
  nameOf: ReadonlyMap<string, string>,
): void {
  if (conflicts.length === 0) {
    return;
  }
  const first = conflicts[0];
  const item = formatConflictItem(first.excludedKey, nameOf);
  const shown = first.requiredBy.slice(0, MAX_CONFLICT_DEPENDENTS).map((key) => formatConflictItem(key, nameOf));
  const more = first.requiredBy.length - shown.length;
  const neededBy = more > 0 ? `${shown.join(", ")} and ${more} more` : shown.join(", ");
  refuse(`${item} is needed by ${neededBy}: leave those out too, or keep it.`);
}

function leftOutCountsByKind(
  diff: readonly EntityDiff[],
  operations: ReadonlyArray<{ sourceKey: string }>,
  excludedChatKinds: Partial<Record<ImportChatKind, number>> | undefined,
): Record<string, number> {
  const plannedKeys = new Set(operations.map((entity) => entity.sourceKey));
  const counts: Record<string, number> = {};
  let chatsCountedByKindFilter = 0;
  for (const count of Object.values(excludedChatKinds ?? {})) {
    chatsCountedByKindFilter += count ?? 0;
  }
  let leftOutChatsTotal = 0;
  for (const entity of diff) {
    const key = `${entity.type}:${entity.id}`;
    if (plannedKeys.has(key) || isInstanceKey(key)) {
      continue;
    }
    if (entity.type === "chat") {
      leftOutChatsTotal += 1;
    } else {
      counts[entity.type] = (counts[entity.type] ?? 0) + 1;
    }
  }
  const extraLeftOutChats = Math.max(0, leftOutChatsTotal - chatsCountedByKindFilter);
  if (extraLeftOutChats > 0) {
    counts.chat = extraLeftOutChats;
  }
  return counts;
}

/**
 * The new projects' names, checked: each names a project the backup holds that
 * is not put into one here, is printable and short, shows as something on the
 * card, and clashes with no project here and no other new name.
 */
function checkedProjectNames(
  names: Record<string, string>,
  projects: ReadonlyMap<string, string>,
  projectIdMap: Record<string, string>,
): Record<string, string> {
  const live = new Set(listProjects().map((project) => nameKey(project.name)));
  const taken = new Set<string>();
  const checked: Record<string, string> = {};
  for (const [sourceProjectId, raw] of Object.entries(names)) {
    if (!projects.has(sourceProjectId)) {
      refuse(`projectNames names ${quoted(sourceProjectId) || "a project"}, which the backup does not hold.`);
    }
    if (sourceProjectId in projectIdMap) {
      refuse(
        `projectNames and projectIdMap both name ${quoted(sourceProjectId)}: it goes into a project here or becomes a new one, not both.`,
      );
    }
    const name = typeof raw === "string" ? raw.trim() : "";
    if (
      !name ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name) ||
      codePointsOf(name).length > MAX_NEW_PROJECT_NAME ||
      !quoted(name)
    ) {
      refuse(
        `The new name for ${quoted(sourceProjectId)} must be 1 to ${MAX_NEW_PROJECT_NAME} printable characters on one line, with letters or numbers.`,
      );
    }
    const key = nameKey(name);
    if (live.has(key)) {
      refuse(
        `A project named ${quoted(name)} is already here: choose another name, or put it into that project with projectIdMap.`,
      );
    }
    if (taken.has(key)) {
      refuse(`Two new projects would both be named ${quoted(name)}.`);
    }
    taken.add(key);
    checked[sourceProjectId] = name;
  }
  return checked;
}

/**
 * Each kind's own clash rule, checked against the kinds the backup holds and
 * expanded to one exception per item of that kind. A chat is never replaced
 * (D-fa2eef18), and the instance part has no rule.
 */
function checkedCollisionsByType(
  rules: Record<string, string>,
  diff: readonly EntityDiff[],
): { byKind: Record<string, "skip" | "overwrite">; exceptions: Record<string, "skip" | "overwrite"> } {
  const kinds = new Map(diff.map((entity) => [entity.type.toLowerCase(), entity.type as string]));
  const byKind: Record<string, "skip" | "overwrite"> = {};
  for (const [rawKind, rule] of Object.entries(rules)) {
    const asked = rawKind.trim().toLowerCase();
    if (asked === INSTANCE_ENTITY_TYPE) {
      throw new AgentImportRefusal(INSTANCE_REFUSAL);
    }
    if (rule !== "skip" && rule !== "overwrite") {
      refuse(`The rule for ${quoted(rawKind)} must be skip or overwrite.`);
    }
    if (asked === "chat" && rule === "overwrite") {
      refuse("A chat already here is never replaced: leave chats at skip.");
    }
    const kind = kinds.get(asked);
    if (!kind) {
      refuse(`The backup holds no items of the kind ${quoted(rawKind)}.`);
    }
    byKind[kind] = rule;
  }
  const exceptions: Record<string, "skip" | "overwrite"> = {};
  for (const entity of diff) {
    // Every chat is kept, whatever the default rule: the applier refuses to
    // replace one, which would fail the whole apply after the operator's yes.
    const rule = entity.type === "chat" ? "skip" : byKind[entity.type];
    if (rule) {
      exceptions[`${entity.type}:${entity.id}`] = rule;
    }
  }
  return { byKind, exceptions };
}

export const INSTANCE_REFUSAL =
  "An agent's import merges: this instance's own settings (the instance part) are never applied. Plan again without naming the instance part, and everything else in the backup merges.";

export const FRESH_FULL_RESTORE_CHOICES_REFUSAL =
  'On a fresh Arc a full backup restores whole: call import_plan with no choices. To bring in only part as a merge (this Arc keeps its own settings), add "instance:instance" to except with your choices.';

/**
 * The narrow own-traces exception set for `checkFresh` on an agent restore:
 * the single asking chat (from trusted `ctx.sessionKey`, never tool params),
 * the exact move-code and unlock Vault items recorded server-side on this
 * import (`restoreJson.moveCodeVaultItemId`, `restoreJson.unlockVaultItemId`),
 * and `allowSetupTraces: true` (built ONLY here, never from tool params or on
 * the Backups page) for first-run setup traces needed before an agent can run.
 */
export function agentOwnTraces(importId: string, sessionKey?: string): FreshCheckOwnTraces {
  const rec = getImport(importId);
  const state = rec ? readRestoreState(rec) : null;
  return ownTracesFromRestoreState(state, sessionKey);
}

const AUTH_PROFILES_ARCHIVE_REL_PATH = "agents/default/agent/auth-profiles.json";

/**
 * Decides whether a full restore of `importId` will leave the restored Arc
 * with at least one usable AI provider credential.
 *
 * Rule: inspect the backup's own `home/agents/default/agent/auth-profiles.json`
 * (never guessed from `includesSecrets` alone). A vault-sourced credential ref
 * counts as usable ONLY when its Vault item id is carried in the backup's
 * `instance/vault/items.jsonl` OR already exists in this target Arc's Vault.
 * Secret buffers are zeroed immediately after parsing. Fails closed (`false`)
 * if the bundle or auth-profiles cannot be read.
 */
export async function backupHasUsableProviderKeys(
  importId: string,
  options: Pick<AgentPlanOptions, "freshSources"> = {},
): Promise<boolean> {
  const master = readMasterManifest(importStagingDir(importId));
  const instanceEntity = master?.entities.find(isInstanceSingleton);
  if (!master || !instanceEntity) {
    return false;
  }
  const extractDir = importExtractDir(importId);
  const bundlePath = instanceEntity.path || INSTANCE_ARCHIVE_PATHS.primary;
  let bundle: InstanceBundle | null = null;
  try {
    const absBundle = safeStagingPath(extractDir, bundlePath);
    if (existsSync(absBundle)) {
      bundle = JSON.parse(readFileSync(absBundle, "utf-8")) as InstanceBundle;
    }
  } catch {
    bundle = null;
  }

  const parts = listStagedPartPaths(importId);
  let archive: StagedArchive | null = null;
  try {
    if (parts.length > 0) {
      archive = await StagedArchive.open(importId, parts, master.exportId ?? null);
    }
    if (!bundle && archive?.has(bundlePath)) {
      const rawBundle = await archive.readBuffer(bundlePath, 16 * 1024 * 1024);
      bundle = JSON.parse(rawBundle.toString("utf-8")) as InstanceBundle;
    }
    if (!bundle) {
      return false;
    }
    const authEntry = bundle.files.find((file) => file.root === "home" && file.path === AUTH_PROFILES_ARCHIVE_REL_PATH);
    if (!authEntry) {
      return false;
    }

    let authBuf: Buffer | null = null;
    let parsedAuth: Partial<AuthProfileStore> | null = null;
    try {
      if (archive?.has(authEntry.archivePath)) {
        authBuf = await archive.readBuffer(authEntry.archivePath, 16 * 1024 * 1024);
      } else {
        const extractedAuth = safeStagingPath(extractDir, authEntry.archivePath);
        if (existsSync(extractedAuth)) {
          authBuf = readFileSync(extractedAuth);
        }
      }
      if (!authBuf) {
        return false;
      }
      parsedAuth = JSON.parse(authBuf.toString("utf-8")) as Partial<AuthProfileStore>;
    } catch {
      return false;
    } finally {
      authBuf?.fill(0);
    }

    const profiles =
      parsedAuth && typeof parsedAuth === "object" && parsedAuth.profiles && typeof parsedAuth.profiles === "object"
        ? parsedAuth.profiles
        : {};
    if (Object.keys(profiles).length === 0) {
      return false;
    }

    const availableVaultIds = new Set<string>();
    const vaultArchivePath = bundle.vault?.archivePath;
    if (vaultArchivePath) {
      let vaultBuf: Buffer | null = null;
      try {
        if (archive?.has(vaultArchivePath)) {
          vaultBuf = await archive.readBuffer(vaultArchivePath, 32 * 1024 * 1024);
        } else {
          const extractedVault = safeStagingPath(extractDir, vaultArchivePath);
          if (existsSync(extractedVault)) {
            vaultBuf = readFileSync(extractedVault);
          }
        }
        if (vaultBuf) {
          for (const line of vaultBuf.toString("utf-8").split("\n")) {
            const trimmed = line.trim();
            if (!trimmed) {
              continue;
            }
            try {
              const row = JSON.parse(trimmed) as { item?: { id?: unknown }; id?: unknown };
              const id = typeof row.item?.id === "string" ? row.item.id : typeof row.id === "string" ? row.id : "";
              if (id.trim()) {
                availableVaultIds.add(id.trim());
              }
            } catch {
              // Skip malformed line.
            }
          }
        }
      } catch {
        // Unreadable backup vault lines contribute no IDs.
      } finally {
        vaultBuf?.fill(0);
      }
    }

    try {
      if (options.freshSources?.vaultItems) {
        for (const item of await options.freshSources.vaultItems()) {
          if (item.id?.trim()) {
            availableVaultIds.add(item.id.trim());
          }
        }
      } else {
        const { getVaultService } = await import("../../vault/runtime.js");
        const service = await getVaultService();
        const items = await service.listItems({
          principalType: "operator",
          principalId: "backup-restore",
          consumer: "backup-restore",
          purpose: "check backup provider vault references",
          operator: true,
        });
        for (const item of items) {
          if (item.id?.trim()) {
            availableVaultIds.add(item.id.trim());
          }
        }
      }
    } catch {
      // Fail closed: unreadable target vault contributes no IDs.
    }

    return hasUsableProviderCredentials(profiles, availableVaultIds, parsedAuth.usageStats);
  } catch {
    return false;
  } finally {
    archive?.close();
  }
}

/** True only when both the staged master manifest and the previewed restorable diff carry `instance:instance`. */
function archiveHasInstanceSingleton(importId: string): boolean {
  const master = readMasterManifest(importStagingDir(importId));
  return Boolean(master?.entities.some(isInstanceSingleton)) && diffOfImport(importId).some(isInstanceSingleton);
}

export interface AgentInstanceDecision {
  applies: boolean;
  fresh: FreshCheckResult | null;
  ownTraces: FreshCheckOwnTraces | undefined;
}

/**
 * Single decision gate for whether an agent's plan applies `instance:instance`
 * (a full restore). Used by both `planWithLiveDependencies` and
 * `agentAppliesInstance` so there is never a second copy of the rule.
 */
export async function evaluateAgentInstanceRestore(
  importId: string,
  options: AgentPlanOptions & { except?: readonly string[] } = {},
): Promise<AgentInstanceDecision> {
  const ownTraces = options.ownTraces ?? agentOwnTraces(importId, options.sessionKey);
  if (!archiveHasInstanceSingleton(importId)) {
    return { applies: false, fresh: null, ownTraces };
  }
  const fresh = await checkFresh(options.freshSources, undefined, ownTraces);
  const explicitMerge = options.except?.includes(INSTANCE_ENTITY_KEY) === true;
  return { applies: !explicitMerge && fresh.fresh === true, fresh, ownTraces };
}

/**
 * Whether an agent may apply the `instance` part of this import (a full
 * restore): thin wrapper over `evaluateAgentInstanceRestore`.
 */
export async function agentAppliesInstance(
  importId: string,
  options: AgentPlanOptions & { except?: readonly string[] } = {},
): Promise<boolean> {
  return (await evaluateAgentInstanceRestore(importId, options)).applies;
}

/** True when any choice narrows or reorganises the backup instead of restoring it whole. */
function hasPartialOrMergeChoices(input: AgentResolutionInput): boolean {
  return Boolean(
    (input.select && input.select.length > 0) ||
    (input.except && input.except.length > 0) ||
    (input.exceptKinds && input.exceptKinds.length > 0) ||
    (input.projectNames && Object.keys(input.projectNames).length > 0) ||
    (input.projectIdMap && Object.keys(input.projectIdMap).length > 0) ||
    (input.entityIdMap && Object.keys(input.entityIdMap).length > 0) ||
    (input.collisionsByType && Object.keys(input.collisionsByType).length > 0) ||
    input.collisions === "overwrite",
  );
}

/** True when the caller explicitly named an `instance` key in select, maps or per-type clash rules. */
function namesInstanceChoice(input: AgentResolutionInput): boolean {
  const named = [
    ...(input.select ?? []),
    ...Object.entries(input.entityIdMap ?? {}).flat(),
    ...Object.entries(input.projectIdMap ?? {}).flat(),
  ];
  const byTypeNamesInstance = Object.keys(input.collisionsByType ?? {}).some(
    (kind) => kind.trim().toLowerCase() === INSTANCE_ENTITY_TYPE,
  );
  return byTypeNamesInstance || named.some(isInstanceKey);
}

/** Source label shown on the confirm card: proven host for a pull, archive label for uploaded parts. */
function backupSourceOf(importId: string): { kind: "pull" | "archive"; label: string | null } {
  if (isPullImport(importId)) {
    return { kind: "pull", label: pullSourceHost(importId) };
  }
  const rec = getImport(importId);
  const preview = rec ? readRestoreState(rec).preview : null;
  return { kind: "archive", label: preview?.summary.sourceInstanceLabel ?? null };
}

/** True for a `<type>:<id>` key of the `instance` type, however it is spaced or cased. */
function isInstanceKey(key: string): boolean {
  const type = key.split(":", 1)[0] ?? "";
  return type.trim().toLowerCase() === INSTANCE_ENTITY_TYPE;
}

/** Every item the archive holds, as `<type>:<id>`, from the previewed diff. */
function archiveKeysOf(importId: string): string[] {
  return diffOfImport(importId).map((entity) => `${entity.type}:${entity.id}`);
}

/**
 * Each `except` key must name an item the archive holds, exactly as
 * `<type>:<id>`. The planner ignores any other key, so a kind on its own or a
 * pattern would leave the plan unchanged while the caller believes it was
 * left out: refused, naming the key.
 */
export function checkExceptKeys(except: readonly string[] | undefined, archiveKeys: ReadonlySet<string>): void {
  for (const key of except ?? []) {
    if (!archiveKeys.has(key)) {
      const shown = JSON.stringify(String(key).slice(0, 80));
      throw new AgentImportRefusal(
        `except names ${shown}, which is not an item in this backup: each except key is one item's exact \`<type>:<id>\`, as the plan lists it. A kind or a pattern leaves nothing out.`,
        "invalid_choice",
      );
    }
  }
}

/**
 * The page's resolution for an agent's choices. Unless the instance part may
 * be applied, every `instance` entity the archive holds is left out, and a
 * choice naming one (a selection, or either side of a mapping) is refused.
 */
export function resolutionFrom(
  input: AgentResolutionInput,
  merge: { instanceKeys: readonly string[] } | null = { instanceKeys: [] },
): ImportResolutionV7 {
  const named = [
    ...(input.select ?? []),
    ...Object.entries(input.entityIdMap ?? {}).flat(),
    ...Object.entries(input.projectIdMap ?? {}).flat(),
  ];
  if (merge && named.some(isInstanceKey)) {
    throw new AgentImportRefusal(INSTANCE_REFUSAL);
  }
  const instanceKeys = merge?.instanceKeys ?? [];
  const except = [...new Set([...(input.except ?? []), ...instanceKeys])];
  const exceptChatKinds =
    input.exceptKinds === undefined
      ? undefined
      : Array.isArray(input.exceptKinds)
        ? input.exceptKinds.length > 0
          ? [...new Set(input.exceptKinds)]
          : undefined
        : input.exceptKinds;
  return {
    defaultCollision: input.collisions ?? "skip",
    selection: input.select && input.select.length > 0 ? { mode: "some", ids: input.select } : { mode: "all", except },
    ...(exceptChatKinds ? { exceptChatKinds } : {}),
    missingDeps: "abort",
    ...(input.projectIdMap ? { projectIdMap: input.projectIdMap } : {}),
    ...(input.entityIdMap ? { entityIdMap: input.entityIdMap } : {}),
  };
}

const AUTO_MAPPED_TYPE: EntityTypeV7 = "agent";

function liveAgent(dependencyKey: string): string | null {
  const prefix = `${AUTO_MAPPED_TYPE}:`;
  if (!dependencyKey.startsWith(prefix)) {
    return null;
  }
  const id = dependencyKey.slice(prefix.length);
  try {
    return id && getApplier(AUTO_MAPPED_TYPE).exists(id) === true ? id : null;
  } catch {
    return null;
  }
}

/** Secrets travel only in an encrypted archive: a refusal reason, or null. */
export function secretsRefusal(facts: { includesSecrets: boolean; encrypted: boolean }): string | null {
  return facts.includesSecrets && !facts.encrypted
    ? "This archive says it carries secrets but is not encrypted. The Backups page encrypts every backup with secrets, so this one was not made by it; it is refused."
    : null;
}

/**
 * Plan, mapping each missing agent that is live here under its own id, then
 * plan once more with those mappings. The resolution returned is the one the
 * plan was built from: apply needs it again, with the digest.
 */
export async function planWithLiveDependencies(
  importId: string,
  input: AgentResolutionInput,
  options: AgentPlanOptions = {},
): Promise<AgentPlan> {
  // An unknown import, or one not yet previewed, says so: the choices are read
  // against its preview, which it does not have yet.
  requirePreviewed(importId);
  const master = readMasterManifest(importStagingDir(importId));
  if (master && !isMasterManifestV2(master)) {
    throw new WholeBackupImportRefusal(AGENT_WHOLE_BACKUP_REFUSAL);
  }
  if (input.select && input.select.length > 0 && input.except && input.except.length > 0) {
    refuse("Pass either select or except, not both.");
  }
  const archiveKeys = archiveKeysOf(importId);
  checkExceptKeys(input.except, new Set(archiveKeys));
  const decision = await evaluateAgentInstanceRestore(importId, { ...options, except: input.except });
  const { applies: appliesInstance, fresh, ownTraces } = decision;
  if (appliesInstance && hasPartialOrMergeChoices(input)) {
    if (namesInstanceChoice(input)) {
      throw new AgentImportRefusal(INSTANCE_REFUSAL);
    }
    throw new AgentImportRefusal(FRESH_FULL_RESTORE_CHOICES_REFUSAL, "invalid_choice");
  }
  const mergeOnly = appliesInstance ? null : { instanceKeys: archiveKeys.filter(isInstanceKey) };
  const diff = diffOfImport(importId);
  const projects = archiveProjects(importId);
  const projectNames = checkedProjectNames(input.projectNames ?? {}, projects, input.projectIdMap ?? {});
  const clash = checkedCollisionsByType(input.collisionsByType ?? {}, diff);
  const merge = (choices: AgentResolutionInput): ImportResolutionV7 => ({
    ...resolutionFrom(choices, mergeOnly),
    ...(Object.keys(projectNames).length > 0 ? { projectCreateNames: projectNames } : {}),
    ...(Object.keys(clash.exceptions).length > 0 ? { collisionExceptions: clash.exceptions } : {}),
  });
  let resolution = merge(input);
  // Live `checkFresh(..., ownTraces)` already decided freshness above, so skip
  // only a cached preview `not_fresh` blocker (computed without ownTraces for the page).
  const planOpts = { skipCachedNotFresh: Boolean(appliesInstance && ownTraces) };
  let planned = planImportV7WithOperations(importId, resolution, planOpts);
  const autoMapped: Record<string, string> = {};
  for (const warning of planned.response.warnings) {
    const key =
      warning.code === "missing_dependency" || warning.code === "orphan_agent" ? warning.dependencyKey : undefined;
    const agentId = key && !(key in (input.entityIdMap ?? {})) ? liveAgent(key) : null;
    if (key && agentId) {
      autoMapped[key] = agentId;
    }
  }
  if (Object.keys(autoMapped).length > 0) {
    resolution = merge({ ...input, entityIdMap: { ...autoMapped, ...input.entityIdMap } });
    planned = planImportV7WithOperations(importId, resolution, planOpts);
  }
  // Whatever the choices, a plan that would still apply an `instance` entity
  // is refused before any card. A guard: the selection (resolveV7Resolution)
  // and the planner's dependency rule already leave every one out, so only a
  // change there could reach it.
  if (
    mergeOnly &&
    planned.operations.some(
      (entity) => isInstanceKey(entity.sourceKey) && entity.operation !== "skip" && entity.operation !== "keep",
    )
  ) {
    throw new AgentImportRefusal(INSTANCE_REFUSAL);
  }
  const nameOf = new Map(diff.map((entity) => [`${entity.type}:${entity.id}`, entity.name]));
  checkExcludedDependencyConflicts(planned.excludedDependencyConflicts, nameOf);
  checkNewProjectNames(planned.projects, resolution, projects);
  // The flag apply hands the appliers, read where apply reads it: the staged
  // master manifest, not the summary beside it, which an archive could word differently.
  const includesSecrets = readMasterManifest(importStagingDir(importId))?.flags.includeSecrets === true; // secret-scan-ok: a flag name, not a credential
  const leftOutByKind = leftOutCountsByKind(diff, planned.operations, planned.response.excludedChatKinds);
  const appliedKeys = new Set(
    planned.operations
      .filter((entity) => entity.operation === "create" || entity.operation === "overwrite")
      .map((entity) => entity.sourceKey),
  );
  const orphanAgentByKind = orphanAgentCountsByKind(planned.response.warnings, appliedKeys) as Record<string, number>;
  const skippedCollidingChatEntities = planned.fullRestore
    ? planned.operations.filter((entity) => entity.sourceKey.startsWith("chat:") && entity.operation === "keep")
    : [];
  const skippedCollidingChats = skippedCollidingChatEntities.map((entity) => ({
    sessionKey: entity.targetId,
    name: nameOf.get(entity.sourceKey) ?? entity.targetId,
  }));
  const skippedCollidingChatKeys = new Set(skippedCollidingChatEntities.map((entity) => entity.sourceKey));
  const storedRecord = planned.fullRestore ? getImport(importId) : null;
  const storedState = storedRecord ? readRestoreState(storedRecord) : null;
  const notRestored = planned.fullRestore
    ? resolveFullRestoreLeftOut({
        // Colliding chats are already named in the card's opening sentence;
        // omit them from `collidingChats` here so the card doesn't repeat them.
        // The finished page and `backup_status` still keep them (`import-background.ts`).
        entities:
          skippedCollidingChatKeys.size > 0
            ? planned.operations.filter((entity) => !skippedCollidingChatKeys.has(entity.sourceKey))
            : planned.operations,
        diff,
        itemProblems: storedState?.itemProblems ?? storedState?.preview?.itemProblems ?? [],
      })
    : null;
  const hasProviderKeys = planned.fullRestore ? await backupHasUsableProviderKeys(importId, options) : true;
  const missingDeliveryChannelTasks = planned.fullRestore
    ? 0
    : await countMissingDeliveryChannelTasks(planned.scheduledTaskDeliveryChannels, options);
  return {
    plan: planned.response,
    resolution,
    kinds: countsByKind(planned.operations),
    leftOutByKind,
    orphanAgentByKind,
    fullRestore: planned.fullRestore,
    flowScheduleCount: planned.flowScheduleCount,
    activeJobCount: planned.activeJobCount,
    missingDeliveryChannelTasks,
    includesSecrets,
    autoMapped,
    organisation: organisationOf({ planned, resolution, diff, projects, byKind: clash.byKind }),
    source: backupSourceOf(importId),
    replacesBuiltIns: planned.fullRestore && planned.operations.some((entity) => entity.operation === "overwrite"),
    hasUnlockVaultItem: Boolean(ownTraces?.unlockVaultItemId),
    hasMoveCodeVaultItem: Boolean(ownTraces?.moveCodeVaultItemId),
    hasProviderKeys,
    skippedCollidingChats,
    notRestored,
    fresh,
    ...(ownTraces ? { ownTraces } : {}),
  };
}

/**
 * Every project the plan creates, chosen name or the backup's own, against
 * the projects here and each other: two new projects of one name, or a new
 * one named like a project here, would fail the apply after the yes.
 */
export function checkNewProjectNames(
  planned: ReadonlyArray<{ sourceProjectId: string; create: boolean }>,
  resolution: ImportResolutionV7,
  projects: ReadonlyMap<string, string>,
): void {
  // A name for a project the plan puts into one here would be dropped unseen:
  // the backup's Default Project matches this one by its built-in id.
  for (const [sourceProjectId, name] of Object.entries(resolution.projectCreateNames ?? {})) {
    if (planned.some((item) => item.sourceProjectId === sourceProjectId && !item.create)) {
      const backupName = projects.get(sourceProjectId) ?? sourceProjectId;
      refuse(
        `projectNames names “${quoted(name)}” for “${quoted(backupName)}”, but the plan puts that project into a project already here, so no new project would be made. Put it into another project here with projectIdMap, or leave out its projectNames entry.`,
      );
    }
  }
  const live = new Set(listProjects().map((project) => nameKey(project.name)));
  const seen = new Set<string>();
  for (const project of planned.filter((item) => item.create)) {
    const name = resolution.projectCreateNames?.[project.sourceProjectId] ?? projects.get(project.sourceProjectId);
    if (!name) {
      continue;
    }
    const key = nameKey(name);
    if (live.has(key) || seen.has(key)) {
      refuse(
        `More than one project would be named ${quoted(name)}: give the new one another name with projectNames, or put it into the project here with projectIdMap.`,
      );
    }
    seen.add(key);
  }
}

/** The name the operator knows a Memory Space or workspace here by, or null. */
function liveNameOf(kind: string, targetId: string): string | null {
  if (kind === "memorySystem") {
    const space = getMemorySystem(targetId);
    return space ? (space.title ?? space.slug) : null;
  }
  const row = getOrchestrationDb()
    .prepare("SELECT name FROM workspaces WHERE id = ?")
    .get(...sqlParams(targetId)) as { name: string } | undefined;
  return row?.name ?? null;
}

const NAMED_WHEN_REPLACED: ReadonlySet<string> = new Set(["memorySystem", "workspace"]);

/**
 * Counts planned scheduled tasks on a merge whose explicit delivery channel
 * isn't set up on this Arc. Dynamically imports config and channel selection
 * only when the plan actually brings tasks with explicit channels, keeping
 * backup's module graph light.
 */
async function countMissingDeliveryChannelTasks(
  channelsByCount: Readonly<Record<string, number>>,
  options: Pick<AgentPlanOptions, "configuredChannels"> = {},
): Promise<number> {
  const entries = Object.entries(channelsByCount).filter(([, count]) => count > 0);
  if (entries.length === 0) {
    return 0;
  }
  const { normalizeMessageChannel } = await import("../../utils/message-channel.js");
  const normalize = (channel: string): string => normalizeMessageChannel(channel) ?? channel.trim().toLowerCase();
  let rawConfigured: readonly string[];
  if (options.configuredChannels) {
    rawConfigured = await options.configuredChannels();
  } else {
    const [{ loadConfig }, { listConfiguredMessageChannels }] = await Promise.all([
      import("../../config/config.js"),
      import("../../infra/outbound/channel-selection.js"),
    ]);
    rawConfigured = await listConfiguredMessageChannels(loadConfig());
  }
  const configured = new Set(rawConfigured.map(normalize));
  let missing = 0;
  for (const [channel, count] of entries) {
    if (!configured.has(normalize(channel))) {
      missing += count;
    }
  }
  return missing;
}

/** Where the plan puts things and what it does on a clash, read from the plan itself. */
export function organisationOf(params: {
  planned: Omit<
    ReturnType<typeof planImportV7WithOperations>,
    "excludedDependencyConflicts" | "scheduledTaskDeliveryChannels"
  > &
    Partial<
      Pick<
        ReturnType<typeof planImportV7WithOperations>,
        "excludedDependencyConflicts" | "scheduledTaskDeliveryChannels"
      >
    >;
  resolution: ImportResolutionV7;
  diff: readonly EntityDiff[];
  projects: ReadonlyMap<string, string>;
  byKind: Record<string, "skip" | "overwrite">;
}): ImportOrganisation {
  const { planned, resolution, diff, projects } = params;
  const chatKindsLeftOut = Object.values(planned.response.excludedChatKinds ?? {}).some((count) => (count ?? 0) > 0);
  const nameOf = new Map(diff.map((entity) => [`${entity.type}:${entity.id}`, entity.name]));
  const plannedKinds = new Set(
    planned.operations.map((entity) => entity.sourceKey.slice(0, entity.sourceKey.indexOf(":"))),
  );
  return {
    projects: planned.projects.map((project) => {
      const from = projects.get(project.sourceProjectId) ?? project.sourceProjectId;
      return project.create
        ? { from, to: resolution.projectCreateNames?.[project.sourceProjectId] ?? from, isNew: true }
        : {
            from,
            to: getProject(project.targetProjectId)?.name ?? project.targetProjectId,
            isNew: false,
            ...(project.matchedByName ? { matchedByName: true as const } : {}),
          };
    }),
    clash: { byDefault: resolution.defaultCollision, byKind: params.byKind },
    replaced: planned.operations
      .filter((entity) => entity.operation === "overwrite")
      .map((entity) => ({ ...entity, kind: entity.sourceKey.slice(0, entity.sourceKey.indexOf(":")) }))
      .filter((entity) => NAMED_WHEN_REPLACED.has(entity.kind))
      .map((entity) => {
        // The one lost is the one here, by its own name; the backup's name beside it when they differ.
        const incoming = nameOf.get(entity.sourceKey) ?? entity.sourceKey;
        const live = liveNameOf(entity.kind, entity.targetId) ?? incoming;
        return { kind: entity.kind, name: live, ...(nameKey(live) !== nameKey(incoming) ? { incoming } : {}) };
      }),
    // Chats the kind filter left out have their own card line; not named twice.
    kindsLeftOut: [...new Set(diff.map((entity) => entity.type as string))].filter(
      (kind) => !plannedKinds.has(kind) && !(kind === "chat" && chatKindsLeftOut),
    ),
  };
}

export async function applyPlanned(params: {
  importId: string;
  resolution: ImportResolutionV7;
  planDigest: string;
  includesSecrets: boolean;
  actor: string;
  sessionKey?: string;
  approvingTurn?: TurnOrigin;
  ownTraces?: FreshCheckOwnTraces;
  autoGoLive?: boolean;
  applyOptions?: StartApplyOptions;
}): Promise<void> {
  // The page's apply door refuses anything but a previewed import; so does this one.
  if (getImport(params.importId)?.status !== "previewed") {
    throw new Error("import_not_previewed");
  }
  const refusal = secretsRefusal({
    includesSecrets: params.includesSecrets, // secret-scan-ok: a flag name, not a credential
    encrypted: isImportEncrypted(params.importId),
  });
  if (refusal) {
    throw new Error(refusal);
  }
  const checks =
    params.applyOptions?.checks || params.ownTraces
      ? {
          ...params.applyOptions?.checks,
          ...(params.ownTraces ? { ownTraces: params.ownTraces } : {}),
        }
      : undefined;
  await startApply(
    params.importId,
    {
      resolution: params.resolution,
      planDigest: params.planDigest,
      actor: params.actor,
      ...(params.sessionKey ? { startedBySessionKey: params.sessionKey } : {}),
      ...(params.approvingTurn ? { approvingTurn: params.approvingTurn } : {}),
      ...(params.autoGoLive ? { autoGoLive: true } : {}),
    },
    {
      ...params.applyOptions,
      ...(checks ? { checks } : {}),
    },
  );
}
