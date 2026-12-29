// The fresh check: may this instance take a full restore?
//
// An instance is fresh when, in the `instance` scope, the workbench's own
// candidate lists hold nothing but the census's boot defaults (no chats, jobs,
// flows, scheduled tasks, contact lists, custom skills, system notes or Memory
// Spaces beyond those a new tenant boots with; no agents beyond the built-in
// ones; no project beyond Default and no Workspace beyond the built-in ones),
// and the stores the `instance` part replaces hold none of the operator's own
// data: no connected channel or provider accounts (the platform's own
// infrastructure credentials are not accounts), no API keys beyond the
// runtime's own service key, no vault items beyond platform-managed ones, no
// teams of agents (the part's rows would merge into them), no hosted sites,
// agent-built tools, installed hooks or plugins, A2A pairings or webhook
// endpoints of the operator's (config-declared webhooks follow the config the
// restore replaces), and nothing of the operator's in the
// databases the restore replaces whole: no phone lines, team chat threads,
// model routing of their own, or provider connections they made (the ones
// the boot seeds from the config are not theirs).
//
// Strict, as ruled on 2026-09-30 (decision 1), and it says exactly what it
// found. Usage and logs from before the restore do not count: they are
// replaced. A store the check cannot read counts as holding something: a
// vault it cannot open may hold items the restore would sit beside, so the
// check fails closed rather than calling the instance fresh.
//
// Plan: private-repo/1p/plans/backup-restore/sections/03-full-export-import.md ("Restore", "Fresh, precisely").

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isPlatformOwnedProfile } from "../agents/auth-profiles/credential-state.js";
import type { AuthProfileCredential, ProfileUsageStats } from "../agents/auth-profiles/types.js";
import {
  readSkillNoteWriters,
  sha256Hex,
  UNKNOWN_NOTE_WRITER,
  type SkillNoteWriterRow,
} from "../agents/memory/skill-note-writers.js";
import { DEFAULT_ACCOUNT_POOL_ID, DEFAULT_ACCOUNT_POOL_NAME } from "../agents/routing/pools-store.js";
import { resolvePlayerOneStateDir } from "../canon/paths.js";
import { isPlayerOnePlanAccount } from "../canon/player-one-plans.js";
import { loadConfig } from "../config/config.js";
import { coerceSecretRef } from "../config/types.secrets.js";
import { HISTORY_READ_SERVICE_KEY_NAME, listApiKeys } from "../gateway/api-keys-store.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { getTaggedLogger } from "../logging/tagged-log.js";
import { ONBOARDING_SESSION_KEY } from "../platform/onboarding-kickoff.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { getOrchestrationDb } from "../player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID, listProjects } from "../projects/store.js";
import { yieldTurnIfDue } from "../shared/event-loop-turns.js";
import { listTeamRecords } from "../teams/store.js";
import { resolveConfigDir } from "../utils.js";
import { isPlatformManagedVaultItem } from "../vault/managed-items.js";
import { isBackupCodeVaultItem } from "../vault/provenance.js";
import type { VaultItemMetadata, VaultItemStatus } from "../vault/types.js";
import { PERSONAL_NOTES_WORKSPACE_DESCRIPTION, bootDefaultKey, type WorkspaceFacts } from "./census.js";
import { censusKey, type FreshCheckFinding, type FreshCheckResult, type FreshCheckStore } from "./full-contracts.js";
import type { EntityType } from "./manifest.js";
import {
  isOwnInstallFoldVaultItem,
  ownInstallFoldCredentialId,
  singleActiveOwnInstallFoldVaultItem,
} from "./own-fold-vault-item.js";
import { findSkillDir } from "./pack-skills.js";
import type { ListedEntity } from "./pack-types.js";
import { listConfiguredChannelAccounts } from "./restore-hold.js";
import { isUntouchedArcWelcomeChat } from "./welcome-chat.js";

/**
 * Entity types whose candidate lists the check reads: every type with a
 * packer. Teams have none: their rows are `instance` census tables, read below
 * as the `teams` store.
 */
export const FRESH_CHECK_ENTITY_TYPES: readonly EntityType[] = [
  "agent",
  "workspace",
  "memorySystem",
  "chat",
  "job",
  "flow",
  "flowProvider",
  "scheduledTask",
  "contactList",
  "skill",
  "projectSkill",
  "systemNote",
];

/** Census keys of the stores the check reads, for the findings' areas, by the name each finding carries. */
export const FRESH_CHECK_STORE_KEYS = {
  channels: censusKey({ kind: "configKey", key: "channels" }),
  providerAccounts: censusKey({ kind: "path", root: "home", path: "agents/default/agent/auth-profiles.json" }),
  apiKeys: censusKey({ kind: "table", database: "1p.db", table: "api_keys" }),
  vaultItems: censusKey({ kind: "path", root: "state", path: "vault.db" }),
  hostedSites: censusKey({ kind: "path", root: "state", path: "site-mounts.json" }),
  dynamicTools: censusKey({ kind: "path", root: "state", path: "dynamic-tools" }),
  installedHooks: censusKey({ kind: "path", root: "cfg", path: "hooks" }),
  installedPlugins: censusKey({ kind: "path", root: "cfg", path: "extensions" }),
  a2aPairings: censusKey({ kind: "table", database: "1p.db", table: "a2a_peers" }),
  webhookEndpoints: censusKey({ kind: "table", database: "orchestration.db", table: "webhook_endpoints" }),
  phoneLines: censusKey({ kind: "path", root: "state", path: "phone-lines.db" }),
  teamChat: censusKey({ kind: "path", root: "state", path: "team-chat.db" }),
  modelRouting: censusKey({ kind: "path", root: "state", path: "routing.db" }),
  providerConnections: censusKey({ kind: "path", root: "state", path: "providers.db" }),
  teams: censusKey({ kind: "table", database: "1p.db", table: "teams" }),
} as const satisfies Record<FreshCheckStore, string>;

/** The area of a finding in one of those stores. */
function storeArea(store: FreshCheckStore): FreshCheckFinding["area"] {
  return { kind: "store", censusKey: FRESH_CHECK_STORE_KEYS[store], store };
}

/** The stores the check reads besides the candidate lists, each answering the names it holds. */
const LISTED_STORES = [
  "hostedSites",
  "dynamicTools",
  "installedHooks",
  "installedPlugins",
  "a2aPairings",
  "webhookEndpoints",
  "phoneLines",
  "teamChat",
  "modelRouting",
  "providerConnections",
  "teams",
] as const satisfies ReadonlyArray<FreshCheckStore>;

/** What a finding names for a store the check could not read. */
export const UNREADABLE_STORE_EXAMPLE = "could not be read";

/** The runtime's own service keys, which a new tenant mints for itself. */
const RUNTIME_SERVICE_KEY_NAMES = new Set([HISTORY_READ_SERVICE_KEY_NAME]);

const MAX_EXAMPLES = 3;

export type { WorkspaceFacts } from "./census.js";

/**
 * Traces created by first-run onboarding and the agent restore flow itself on a
 * fresh Arc: the single asking chat, the exact move-code and unlock Vault items
 * this import used, and (only when `allowSetupTraces` is set by `agentOwnTraces`)
 * the setup traces needed before an agent can run (`agent:main:aa:onboarding`,
 * provider/routing stores, and Vault items directly referenced by active
 * providers). Built only by the agent import tools from trusted runtime context
 * and server-side import state, never from tool arguments and never by the
 * Backups page.
 */
export interface FreshCheckOwnTraces {
  /** Session key of the single asking chat (matched canonically; never its subagents or children). */
  chatSessionKey?: string;
  /** Exact Vault item id that unlocked this import (`restoreJson.unlockVaultItemId`). */
  unlockVaultItemId?: string;
  /** Exact Vault item id that supplied the move code (`restoreJson.moveCodeVaultItemId`). */
  moveCodeVaultItemId?: string;
  /**
   * Set ONLY by `agentOwnTraces` on the agent restore path (never from tool
   * params, never by the Backups page, never stored on previews). Exempts
   * `ONBOARDING_SESSION_KEY`, provider/routing stores (which full restore
   * replaces whole), and Vault items directly referenced by active provider
   * credentials or router management keys.
   */
  allowSetupTraces?: boolean;
}

/**
 * Pure builder for the trusted own-traces set an agent restore or live
 * `backup_status` freshness check exempts (calling chat, recorded unlock/move
 * Vault items from `restoreJson`, and first-run setup traces). Kept here so
 * `status-tool.ts` never imports `import-plan-run.ts` / `apply.ts`.
 */
export function ownTracesFromRestoreState(
  state: { unlockVaultItemId?: string | null; moveCodeVaultItemId?: string | null } | null | undefined,
  sessionKey?: string,
): FreshCheckOwnTraces {
  const chatSessionKey = typeof sessionKey === "string" && sessionKey.trim() ? sessionKey.trim() : undefined;
  const unlockVaultItemId = state?.unlockVaultItemId?.trim() || undefined;
  const moveCodeVaultItemId = state?.moveCodeVaultItemId?.trim() || undefined;
  return {
    ...(chatSessionKey ? { chatSessionKey } : {}),
    ...(unlockVaultItemId ? { unlockVaultItemId } : {}),
    ...(moveCodeVaultItemId ? { moveCodeVaultItemId } : {}),
    allowSetupTraces: true,
  };
}

/** Where the check reads. Every reader has a default over the live stores; tests pass their own world. */
export interface FreshCheckSources {
  listCandidates: (type: EntityType, projectIds: readonly string[]) => Promise<ListedEntity[]>;
  workspaceFacts: () => Map<string, WorkspaceFacts>;
  projects: () => Array<{ id: string; name: string }>;
  channels: () => unknown;
  providerAccountIds: () => Promise<string[]>;
  /** Vault item IDs directly referenced by active provider credentials or provider router management keys. Fails closed to an empty set on read error. */
  providerVaultItemIds?: () => Promise<ReadonlySet<string>>;
  apiKeys: () => Array<{ name: string; revokedAt: number | null }>;
  vaultItems: () => Promise<
    Array<{ id?: string; title: string; metadata: VaultItemMetadata; status?: VaultItemStatus }>
  >;
  /**
   * The credential id (`endpoint:<hash>:process-env:FOLD_TOKEN`) for this
   * install's own Fold address and `FOLD_TOKEN` environment variable, or null
   * when either cannot be determined (then no Fold Vault item is exempt).
   */
  ownFoldCredentialId?: () => string | null;
  /**
   * True only when `sessionKey` is Arc's own onboarding welcome chat, was not
   * imported, and no person has written or answered in it (Backups page only;
   * fails closed to `false`).
   */
  isUntouchedWelcomeChat?: (sessionKey: string) => Promise<boolean> | boolean;
  /**
   * The stamp rows of who wrote each shared skill's NOTES.md (`skill_note_writers`). Throws when the table cannot
   * be read, and then no note is exempt.
   */
  noteWriters: () => SkillNoteWriterRow[];
  /**
   * What a shared skill's folder holds: its file names, and the sha-256 of its NOTES.md when it has one. Null when
   * the folder cannot be read.
   */
  skillFolder: (id: string) => { files: string[]; notesSha256: string | null } | null;
  /** Hosted sites and apps, by name. */
  hostedSites: () => string[];
  /** Agent-built tools, by name. */
  dynamicTools: () => Promise<string[]>;
  /** Installed hooks (`cfg/hooks/`), by folder. */
  installedHooks: () => string[];
  /** Installed plugins (`cfg/extensions/`), by folder. */
  installedPlugins: () => string[];
  /** Paired A2A instances, never this instance's own identity. */
  a2aPairings: () => string[];
  /** Webhook endpoints the operator or a flow made, live; config-declared ones follow the config. */
  webhookEndpoints: () => string[];
  /** Phone lines (`phone-lines.db`); their call history is a log and does not count. */
  phoneLines: () => string[];
  /** Team chat threads (`team-chat.db`). */
  teamChat: () => string[];
  /** The operator's model routing (`routing.db`): rules, lists, the default chain, the provider order, account/agent pools and ignored models. */
  modelRouting: () => string[];
  /** Provider connections the operator made (`providers.db`); the ones the boot seeds from the config are not theirs. */
  providerConnections: () => string[];
  /**
   * Teams of agents, by name. A full restore puts its team rows in with
   * `INSERT OR REPLACE`, which would merge them into these, so a target that
   * holds any is not fresh.
   */
  teams: () => string[];
}

const log = getTaggedLogger("backup-restore");

const PERSONAL_NOTES_BOOT_DEFAULT_KEY = `workspace:description:${PERSONAL_NOTES_WORKSPACE_DESCRIPTION}`;

/** Stores exempted on the agent path when `ownTraces.allowSetupTraces` is true (replaced whole by a full restore). */
const AGENT_SETUP_EXEMPT_LISTED_STORES: ReadonlySet<FreshCheckStore> = new Set(["providerConnections", "modelRouting"]);

export { isOwnInstallFoldVaultItem, ownInstallFoldCredentialId };

/** True when a candidate is one of the census's boot defaults, matched by the field the default names. */
export function isBootDefault(
  type: EntityType,
  candidate: ListedEntity,
  workspaceFacts: Map<string, WorkspaceFacts>,
): boolean {
  const facts = type === "workspace" ? workspaceFacts.get(candidate.id) : null;
  const key = bootDefaultKey(type, candidate.id, facts);
  if (key === null) {
    return false;
  }
  // Auto-created personal Notes workspace (`__personal_notes__`): exempt ONLY when its
  // folder on disk has zero entries (fails closed if non-empty or unreadable).
  if (key === PERSONAL_NOTES_BOOT_DEFAULT_KEY) {
    return facts?.isEmpty === true;
  }
  return true;
}

function finding(area: FreshCheckFinding["area"], names: string[]): FreshCheckFinding {
  return { area, count: names.length, examples: names.slice(0, MAX_EXAMPLES) };
}

/**
 * True when a shared skill candidate is nothing but notes the asking chat saved (T-1207): its folder holds only
 * NOTES.md, the stamp rows are all that chat's (none unknown), and the file is still what the newest stamped write
 * left. No stamp, another chat, an unknown writer, a changed file, an unreadable table or folder: not exempt.
 */
function isOwnSkillNotes(
  read: FreshCheckSources,
  id: string,
  askingChatKey: string,
  canonicalize: (k: string) => string,
  allNoteWriters: readonly SkillNoteWriterRow[] | null,
) {
  if (!allNoteWriters) {
    return false;
  }
  try {
    const rows = allNoteWriters.filter((row) => row.skill === id);
    const newest = rows.at(-1);
    if (!newest || rows.some((row) => row.sessionKey === UNKNOWN_NOTE_WRITER)) {
      return false;
    }
    if (rows.some((row) => canonicalize(row.sessionKey) !== askingChatKey)) {
      return false;
    }
    const folder = read.skillFolder(id);
    return (
      folder !== null &&
      folder.files.length === 1 &&
      folder.files[0] === "NOTES.md" &&
      folder.notesSha256 !== null &&
      folder.notesSha256 === newest.sha256
    );
  } catch {
    return false;
  }
}

/** Runs the fresh check. */
export async function checkFresh(
  sources: Partial<FreshCheckSources> = {},
  now: () => Date = () => new Date(),
  ownTraces?: FreshCheckOwnTraces,
): Promise<FreshCheckResult> {
  const read = { ...defaultSources(), ...sources };
  const findings: FreshCheckFinding[] = [];
  const allowSetup = ownTraces?.allowSetupTraces === true;
  const rawExemptChat = ownTraces?.chatSessionKey?.trim() || null;
  let chatKeys: { canonicalize: (key: string) => string; onboardingKey: string } | null = null;
  const loadChatKeys = async (): Promise<{ canonicalize: (key: string) => string; onboardingKey: string }> => {
    const { canonicalSessionKey } = await import("../ui-cards/index.js");
    const canonicalize = (key: string) => canonicalSessionKey(key);
    return { canonicalize, onboardingKey: canonicalize(ONBOARDING_SESSION_KEY) };
  };
  const exemptChatKeys = new Set<string>();
  let askingChatKey: string | null = null;
  if (rawExemptChat || allowSetup) {
    chatKeys = await loadChatKeys();
    if (rawExemptChat) {
      exemptChatKeys.add(chatKeys.canonicalize(rawExemptChat));
      askingChatKey = chatKeys.canonicalize(rawExemptChat);
    }
    if (allowSetup) {
      exemptChatKeys.add(chatKeys.onboardingKey);
    }
  }
  const readIsUntouchedWelcomeChat = async (sessionKey: string): Promise<boolean> => {
    try {
      return Boolean(await (read.isUntouchedWelcomeChat ?? isUntouchedArcWelcomeChat)(sessionKey));
    } catch {
      return false;
    }
  };
  const exemptVaultItemIds = new Set<string>();
  const unlockVaultItemId = ownTraces?.unlockVaultItemId?.trim() || null;
  if (unlockVaultItemId) {
    exemptVaultItemIds.add(unlockVaultItemId);
  }
  const moveCodeVaultItemId = ownTraces?.moveCodeVaultItemId?.trim() || null;
  if (moveCodeVaultItemId) {
    exemptVaultItemIds.add(moveCodeVaultItemId);
  }
  if (allowSetup) {
    try {
      const providerVaultIds = await (read.providerVaultItemIds ?? defaultProviderVaultItemIds)();
      for (const id of providerVaultIds) {
        if (id.trim()) {
          exemptVaultItemIds.add(id.trim());
        }
      }
    } catch {
      // Fail closed: an unreadable provider store exempts zero extra Vault items.
    }
  }

  const projects = read.projects();
  const extraProjects = projects.filter((project) => project.id !== DEFAULT_PROJECT_ID);
  if (extraProjects.length > 0) {
    findings.push(
      finding(
        { kind: "entity", entityType: "projects" },
        extraProjects.map((project) => project.name),
      ),
    );
  }

  const projectIds = projects.map((project) => project.id);
  await yieldTurnIfDue();
  const workspaceFacts = read.workspaceFacts();
  for (const type of FRESH_CHECK_ENTITY_TYPES) {
    await yieldTurnIfDue();
    const candidates = await read.listCandidates(type, projectIds);
    if (type === "chat" && candidates.length > 0 && !chatKeys) {
      chatKeys = await loadChatKeys();
    }
    let skillNoteWriters: readonly SkillNoteWriterRow[] | null = null;
    if (type === "skill" && chatKeys && askingChatKey !== null && candidates.length > 0) {
      try {
        skillNoteWriters = read.noteWriters();
      } catch {
        skillNoteWriters = null;
      }
    }
    const beyond: ListedEntity[] = [];
    for (let i = 0; i < candidates.length; i += 1) {
      if (type === "skill" || (i > 0 && i % 64 === 0)) {
        await yieldTurnIfDue();
      }
      const candidate = candidates[i];
      let chatExempt = false;
      if (type === "chat" && chatKeys) {
        const canonical = chatKeys.canonicalize(candidate.id);
        if (exemptChatKeys.has(canonical)) {
          chatExempt = true;
        } else if (!allowSetup && canonical === chatKeys.onboardingKey) {
          chatExempt = await readIsUntouchedWelcomeChat(candidate.id);
        }
      }
      if (
        !isBootDefault(type, candidate, workspaceFacts) &&
        !chatExempt &&
        !(
          type === "skill" &&
          chatKeys &&
          askingChatKey !== null &&
          isOwnSkillNotes(read, candidate.id, askingChatKey, chatKeys.canonicalize, skillNoteWriters)
        )
      ) {
        beyond.push(candidate);
      }
    }
    if (beyond.length > 0) {
      findings.push(
        finding(
          { kind: "entity", entityType: type },
          beyond.map((candidate) => candidate.name || candidate.id),
        ),
      );
    }
  }

  await yieldTurnIfDue();
  const channelAccounts = listConfiguredChannelAccounts(read.channels());
  if (channelAccounts.length > 0) {
    findings.push(
      finding(
        storeArea("channels"),
        channelAccounts.map((account) => `${account.channel} (${account.accountId})`),
      ),
    );
  }

  if (!allowSetup) {
    await yieldTurnIfDue();
    const providerAccounts = await read.providerAccountIds();
    if (providerAccounts.length > 0) {
      findings.push(finding(storeArea("providerAccounts"), providerAccounts));
    }
  }

  await yieldTurnIfDue();
  const apiKeys = read
    .apiKeys()
    .filter((key) => key.revokedAt === null && !RUNTIME_SERVICE_KEY_NAMES.has(key.name))
    .map((key) => key.name);
  if (apiKeys.length > 0) {
    findings.push(finding(storeArea("apiKeys"), apiKeys));
  }

  await yieldTurnIfDue();
  let ownFoldCredentialId: string | null = null;
  try {
    ownFoldCredentialId = (read.ownFoldCredentialId ?? ownInstallFoldCredentialId)();
  } catch {
    // Fail closed: when this install's own Fold address or key cannot be
    // worked out, no Fold Vault item is exempt.
    ownFoldCredentialId = null;
  }
  let vaultItems: string[];
  try {
    const allVaultItems = await read.vaultItems();
    const exemptOwnFoldItem = singleActiveOwnInstallFoldVaultItem(allVaultItems, ownFoldCredentialId);
    vaultItems = allVaultItems
      .filter(
        (item) =>
          !isPlatformManagedVaultItem(item.metadata) &&
          item !== exemptOwnFoldItem &&
          !(item.id ? exemptVaultItemIds.has(item.id) : false) &&
          // Agent path only: a backup code an earlier export or move minted (a retried move leaves them behind).
          // Both the locked sourceType and its matching tag are needed, and only the mint writes them.
          !(ownTraces && isBackupCodeVaultItem(item.metadata)),
      )
      .map((item) => item.title);
  } catch (error) {
    // A vault that cannot be read (locked, say) may hold the operator's items.
    log.warn({ evt: "fresh-check-vault-unreadable", error: String(error) }, "vault not readable; not fresh");
    vaultItems = [UNREADABLE_STORE_EXAMPLE];
  }
  if (vaultItems.length > 0) {
    findings.push(finding(storeArea("vaultItems"), vaultItems));
  }

  for (const store of LISTED_STORES) {
    if (allowSetup && AGENT_SETUP_EXEMPT_LISTED_STORES.has(store)) {
      continue;
    }
    await yieldTurnIfDue();
    let names: string[];
    try {
      names = await read[store]();
    } catch (error) {
      log.warn({ evt: "fresh-check-store-unreadable", store, error: String(error) }, "store not readable; not fresh");
      names = [UNREADABLE_STORE_EXAMPLE];
    }
    if (names.length > 0) {
      findings.push(finding(storeArea(store), names));
    }
  }

  const checkedAt = now().toISOString();
  const result: FreshCheckResult =
    findings.length === 0 ? { fresh: true, checkedAt } : { fresh: false, checkedAt, findings };
  return result;
}

function defaultSources(): FreshCheckSources {
  return {
    listCandidates: async (type, projectIds) => {
      const { getPacker, hasPacker } = await import("./pack.js");
      return hasPacker(type) ? await getPacker(type).list("all", { projectIds }) : [];
    },
    workspaceFacts: () => {
      const rows = getOrchestrationDb()
        .prepare("SELECT id, slug, agentId, kind, description, isManual, localPath FROM workspaces")
        .all() as Array<{
        id: string;
        slug: string | null;
        agentId: string | null;
        kind: string | null;
        description: string | null;
        isManual: number | null;
        localPath: string | null;
      }>;
      return new Map(
        rows.map((row) => [
          row.id,
          {
            slug: row.slug,
            agentId: row.agentId,
            kind: row.kind,
            description: row.description,
            isManual: Boolean(row.isManual),
            ...(row.description === PERSONAL_NOTES_WORKSPACE_DESCRIPTION
              ? { isEmpty: isWorkspaceDirEmpty(row.localPath) }
              : {}),
          },
        ]),
      );
    },
    projects: () => listProjects().map((project) => ({ id: project.id, name: project.name })),
    channels: () => (loadConfig() as { channels?: unknown }).channels,
    providerAccountIds: async () => {
      // Canonical read only: the external CLI sync would add a host CLI's
      // login, which is not an account the operator connected here. The
      // platform's own infrastructure keys are not accounts either.
      const { loadAuthProfileStore } = await import("../agents/auth-profiles/store.js");
      return operatorProviderAccountIds(loadAuthProfileStore({ mode: "canonical-no-external-sync" }).profiles);
    },
    providerVaultItemIds: defaultProviderVaultItemIds,
    apiKeys: () => listApiKeys().map((key) => ({ name: key.name, revokedAt: key.revokedAt })),
    vaultItems: async () => {
      // A vault that cannot be read throws, and the check counts it as holding something.
      const { getVaultService } = await import("../vault/runtime.js");
      const service = await getVaultService();
      const items = await service.listItems({
        principalType: "operator",
        principalId: "backup-restore",
        consumer: "backup-restore",
        purpose: "fresh check before a full restore",
        operator: true,
      });
      return items.map((item) => ({
        id: item.id,
        title: item.metadata.title,
        metadata: item.metadata,
        status: item.status,
      }));
    },
    ownFoldCredentialId: () => ownInstallFoldCredentialId(),
    isUntouchedWelcomeChat: (sessionKey) => isUntouchedArcWelcomeChat(sessionKey),
    noteWriters: () => readSkillNoteWriters(),
    skillFolder: (id) => {
      const dir = findSkillDir(id);
      if (!dir) {
        return null;
      }
      try {
        const files = readdirSync(dir);
        const notes = files.includes("NOTES.md") ? readFileSync(join(dir, "NOTES.md")) : null;
        return { files, notesSha256: notes ? sha256Hex(notes) : null };
      } catch {
        return null;
      }
    },
    hostedSites: () => {
      let registry: unknown;
      try {
        registry = JSON.parse(readFileSync(join(resolvePlayerOneStateDir(), "site-mounts.json"), "utf-8"));
      } catch {
        return [];
      }
      return registry && typeof registry === "object" && !Array.isArray(registry)
        ? Object.entries(registry).map(([id, mount]) =>
            mount && typeof mount === "object" && typeof (mount as { name?: unknown }).name === "string"
              ? String((mount as { name: string }).name)
              : id,
          )
        : [];
    },
    dynamicTools: async () => {
      const { listDefinitionsSync } = await import("../agents/tools/dynamic/storage.js");
      return listDefinitionsSync().map((definition) => definition.name);
    },
    installedHooks: () => listFolder(join(resolveConfigDir(), "hooks")),
    installedPlugins: () => listFolder(join(resolveConfigDir(), "extensions")),
    a2aPairings: () =>
      (
        getPlayerOneDb().prepare("SELECT peer_id, label FROM a2a_peers WHERE is_self = 0").all() as Array<{
          peer_id: string;
          label: string | null;
        }>
      ).map((peer) => peer.label || peer.peer_id),
    webhookEndpoints: () =>
      (
        getOrchestrationDb()
          .prepare("SELECT id, name FROM webhook_endpoints WHERE revokedAt IS NULL AND source <> 'config'")
          .all() as Array<{ id: string; name: string | null }>
      ).map((endpoint) => endpoint.name || endpoint.id),
    phoneLines: () =>
      readStateDatabase("phone-lines.db", (db) =>
        hasTable(db, "phone_lines")
          ? (
              db.prepare("SELECT line_id, name FROM phone_lines").all() as Array<{
                line_id: string;
                name: string | null;
              }>
            ).map((line) => line.name || line.line_id)
          : [],
      ),
    teamChat: () =>
      readStateDatabase("team-chat.db", (db) =>
        hasTable(db, "team_chat_threads")
          ? (db.prepare("SELECT thread_id FROM team_chat_threads").all() as Array<{ thread_id: string }>).map(
              (thread) => thread.thread_id,
            )
          : [],
      ),
    modelRouting: () => readStateDatabase("routing.db", operatorRoutingEntries),
    providerConnections: () => readStateDatabase("providers.db", operatorProviderConnections),
    // Through the teams store: it is the only module that reads those tables.
    teams: () => listTeamRecords().map((team) => team.name || team.id),
  };
}

/**
 * Reads one database the restore replaces whole, straight from its file under
 * the state dir: none when it does not exist, and a throw when it cannot be
 * read, which the check counts as holding something.
 */
function readStateDatabase(fileName: string, read: (db: DatabaseSync) => string[]): string[] {
  const path = join(resolvePlayerOneStateDir(), fileName);
  if (!existsSync(path)) {
    return [];
  }
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA query_only = ON");
    return read(db);
  } finally {
    db.close();
  }
}

function hasTable(db: DatabaseSync, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return columns.some((entry) => entry.name === column);
}

function isOperatorCustomizedDefaultPool(pool: {
  name: string;
  account_order_json: string;
  disabled_kinds_json: string | null;
  strategy_json: string;
  placement?: string | null;
  harness_sign_in_refs_json?: string | null;
  allowed_harnesses_json?: string | null;
}): boolean {
  if (pool.name.trim() !== DEFAULT_ACCOUNT_POOL_NAME) {
    return true;
  }
  if (typeof pool.placement === "string" && pool.placement.trim().length > 0) {
    return true;
  }
  if (pool.allowed_harnesses_json !== undefined && pool.allowed_harnesses_json !== null) {
    return true;
  }
  try {
    if (pool.harness_sign_in_refs_json !== undefined && pool.harness_sign_in_refs_json !== null) {
      const refs: unknown = JSON.parse(pool.harness_sign_in_refs_json);
      if (!Array.isArray(refs) || refs.length > 0) {
        return true;
      }
    }
    const order: unknown = JSON.parse(pool.account_order_json);
    // The one-time pool seed (D-1207) puts a new hosted tenant's Player One plan account in Default's list: the
    // platform's own account is no routing the operator set, so only another id makes the list theirs.
    if (!Array.isArray(order) || order.some((id) => typeof id !== "string" || !isPlayerOnePlanAccount(id))) {
      return true;
    }
    if (pool.disabled_kinds_json) {
      const disabled: unknown = JSON.parse(pool.disabled_kinds_json);
      if (
        typeof disabled !== "object" ||
        disabled === null ||
        Object.values(disabled as Record<string, unknown>).some((value) => value === true)
      ) {
        return true;
      }
    }
    const strategy: unknown = JSON.parse(pool.strategy_json);
    if (typeof strategy !== "object" || strategy === null || (strategy as { kind?: unknown }).kind !== "inherit") {
      return true;
    }
    return false;
  } catch {
    return true;
  }
}

/** The model routing an operator set: a new tenant's `routing.db` holds none of it. */
export function operatorRoutingEntries(db: DatabaseSync): string[] {
  const names: string[] = [];
  if (hasTable(db, "routing_rules")) {
    for (const rule of db.prepare("SELECT id FROM routing_rules").all() as Array<{ id: string }>) {
      names.push(`rule ${rule.id}`);
    }
  }
  if (hasTable(db, "routing_lists")) {
    for (const list of db.prepare("SELECT id, label FROM routing_lists").all() as Array<{
      id: string;
      label: string | null;
    }>) {
      names.push(`list ${list.label || list.id}`);
    }
  }
  if (hasTable(db, "routing_settings")) {
    for (const setting of db
      .prepare("SELECT key FROM routing_settings WHERE key IN ('default', 'providerOrder')")
      .all() as Array<{ key: string }>) {
      names.push(setting.key === "default" ? "the default models" : "the provider order");
    }
  }
  if (hasTable(db, "account_pools")) {
    const selectPlacement = hasColumn(db, "account_pools", "placement") ? ", placement" : "";
    const selectHarnessSignInRefs = hasColumn(db, "account_pools", "harness_sign_in_refs_json")
      ? ", harness_sign_in_refs_json"
      : "";
    const selectAllowedHarnesses = hasColumn(db, "account_pools", "allowed_harnesses_json")
      ? ", allowed_harnesses_json"
      : "";
    for (const pool of db
      .prepare(
        `SELECT id, name, account_order_json, disabled_kinds_json, strategy_json${selectPlacement}${selectHarnessSignInRefs}${selectAllowedHarnesses}
         FROM account_pools
         ORDER BY is_default DESC, position ASC, id ASC`,
      )
      .all() as Array<{
      id: string;
      name: string;
      account_order_json: string;
      disabled_kinds_json: string | null;
      strategy_json: string;
      placement?: string | null;
      harness_sign_in_refs_json?: string | null;
      allowed_harnesses_json?: string | null;
    }>) {
      if (pool.id !== DEFAULT_ACCOUNT_POOL_ID || isOperatorCustomizedDefaultPool(pool)) {
        names.push(`pool ${pool.name || pool.id}`);
      }
    }
  }
  if (hasTable(db, "agent_pools")) {
    for (const binding of db.prepare("SELECT agent_id FROM agent_pools ORDER BY agent_id ASC").all() as Array<{
      agent_id: string;
    }>) {
      names.push(`agent pool ${binding.agent_id}`);
    }
  }
  if (hasTable(db, "routing_unavailable")) {
    for (const model of db
      .prepare("SELECT model_key FROM routing_unavailable WHERE reason = 'operator_ignored'")
      .all() as Array<{ model_key: string }>) {
      names.push(`ignored ${model.model_key}`);
    }
  }
  return names;
}

/**
 * The provider connections an operator made: every row a person or an import
 * wrote. The boot's seed from the config, a migration and the Player One AI
 * plan check's marker row (`plan-check`) are not theirs; a row from before the
 * store recorded who wrote it is unknown and not counted.
 */
export function operatorProviderConnections(db: DatabaseSync): string[] {
  if (!hasTable(db, "providers")) {
    return [];
  }
  const columns = new Set(
    (db.prepare("PRAGMA table_info(providers)").all() as Array<{ name: string }>).map((column) => column.name),
  );
  if (!columns.has("updated_by")) {
    return [];
  }
  return (
    db
      .prepare(
        "SELECT id FROM providers WHERE updated_by IS NOT NULL AND updated_by NOT IN ('seed', 'migration', 'plan-check')",
      )
      .all() as Array<{ id: string }>
  ).map((provider) => provider.id);
}

/** Provider accounts the operator connected: every auth profile but the platform's own (infrastructure keys, plan accounts). */
export function operatorProviderAccountIds(profiles: Record<string, AuthProfileCredential>): string[] {
  return Object.entries(profiles)
    .filter(([id, credential]) => !isPlatformOwnedProfile(id, credential))
    .map(([id]) => id);
}

/** True when a profile's usage stats mark it permanently revoked, suspended, or terminal-failed. */
export function isRevokedProviderProfile(stats: ProfileUsageStats | undefined): boolean {
  if (!stats) {
    return false;
  }
  return (
    stats.disabledReason === "auth_permanent" ||
    stats.disabledReason === "suspended" ||
    stats.oauthRefreshFailure?.kind === "terminal"
  );
}

function credentialSecretRef(credential: AuthProfileCredential): unknown {
  if (credential.type === "api_key") {
    return credential.keyRef;
  }
  if (credential.type === "token") {
    return credential.tokenRef;
  }
  if (credential.type === "oauth") {
    return credential.oauthRef;
  }
  return undefined;
}

/**
 * Exact Vault item IDs referenced by active (non-revoked) auth-profile credentials.
 * Deleted profiles are absent from `profiles`; revoked profiles are skipped.
 */
export function providerVaultItemIdsFromProfiles(
  profiles: Record<string, AuthProfileCredential>,
  usageStats?: Record<string, ProfileUsageStats>,
): Set<string> {
  const ids = new Set<string>();
  for (const [profileId, credential] of Object.entries(profiles)) {
    if (credential.type === "machine" || isRevokedProviderProfile(usageStats?.[profileId])) {
      continue;
    }
    const ref = coerceSecretRef(credentialSecretRef(credential));
    if (ref?.source === "vault" && ref.id.trim()) {
      ids.add(ref.id.trim());
    }
  }
  return ids;
}

/** Exact Vault item IDs referenced by `providers.db` router-panel management keys. */
export function providerManagementVaultItemIds(db: DatabaseSync): string[] {
  if (!hasTable(db, "providers")) {
    return [];
  }
  const columns = new Set(
    (db.prepare("PRAGMA table_info(providers)").all() as Array<{ name: string }>).map((column) => column.name),
  );
  if (!columns.has("meta_json")) {
    return [];
  }
  const rows = db
    .prepare(
      `SELECT json_extract(meta_json, '$.routerPanel.managementKeyVaultItemId') AS id
         FROM providers
        WHERE meta_json IS NOT NULL
          AND json_valid(meta_json)
          AND json_extract(meta_json, '$.routerPanel.managementKeyVaultItemId') IS NOT NULL`,
    )
    .all() as Array<{ id: unknown }>;
  const ids: string[] = [];
  for (const row of rows) {
    if (typeof row.id === "string" && row.id.trim()) {
      ids.push(row.id.trim());
    }
  }
  return ids;
}

/**
 * Reads Vault item IDs directly referenced by live active provider credentials
 * (canonical `auth-profiles.json`, no external sync) and `providers.db` router
 * management keys. Fails closed per store: an unreadable store contributes no IDs.
 */
export async function defaultProviderVaultItemIds(): Promise<Set<string>> {
  const ids = new Set<string>();
  try {
    const { loadAuthProfileStore } = await import("../agents/auth-profiles/store.js");
    const store = loadAuthProfileStore({ mode: "canonical-no-external-sync" });
    for (const id of providerVaultItemIdsFromProfiles(store.profiles, store.usageStats)) {
      ids.add(id);
    }
  } catch {
    // Fail closed: an unreadable auth-profiles store exempts zero Vault items.
  }
  try {
    for (const id of readStateDatabase("providers.db", providerManagementVaultItemIds)) {
      ids.add(id);
    }
  } catch {
    // Fail closed: an unreadable providers.db exempts zero Vault items.
  }
  return ids;
}

/**
 * True when `profiles` contains at least one active, usable AI provider
 * credential once restored against `availableVaultIds` (the union of Vault item
 * IDs carried in the backup and Vault item IDs already held on the target).
 *
 * A vault-sourced `keyRef` / `tokenRef` / `oauthRef` counts as usable ONLY when
 * `availableVaultIds.has(ref.id)`. Inline secrets and non-vault refs (`env`,
 * `file`, `exec`) count as usable. Platform infrastructure profiles (non-plan)
 * and machine sign-ins do not count.
 */
export function hasUsableProviderCredentials(
  profiles: Record<string, AuthProfileCredential>,
  availableVaultIds: ReadonlySet<string>,
  usageStats?: Record<string, ProfileUsageStats>,
): boolean {
  for (const [profileId, credential] of Object.entries(profiles)) {
    if (credential.type === "machine") {
      continue;
    }
    if (isPlatformOwnedProfile(profileId, credential) && !isPlayerOnePlanAccount(profileId)) {
      continue;
    }
    if (isRevokedProviderProfile(usageStats?.[profileId])) {
      continue;
    }
    if (credential.type === "api_key" && typeof credential.key === "string" && credential.key.trim().length > 0) {
      return true;
    }
    if (credential.type === "token" && typeof credential.token === "string" && credential.token.trim().length > 0) {
      return true;
    }
    if (
      credential.type === "oauth" &&
      ((typeof credential.access === "string" && credential.access.trim().length > 0) ||
        (typeof credential.refresh === "string" && credential.refresh.trim().length > 0))
    ) {
      return true;
    }
    const ref = coerceSecretRef(credentialSecretRef(credential));
    if (!ref) {
      continue;
    }
    if (ref.source === "vault") {
      if (availableVaultIds.has(ref.id.trim())) {
        return true;
      }
      continue;
    }
    return true;
  }
  return false;
}

/**
 * True when the live instance currently holds at least one usable AI provider
 * credential in its canonical auth store (against live Vault item IDs). Fails
 * closed to `false` if either store cannot be read.
 */
export async function hasLiveUsableProviderCredentials(): Promise<boolean> {
  try {
    const { loadAuthProfileStore } = await import("../agents/auth-profiles/store.js");
    const store = loadAuthProfileStore({ mode: "canonical-no-external-sync" });
    const vaultIds = new Set<string>();
    try {
      const { getVaultService } = await import("../vault/runtime.js");
      const service = await getVaultService();
      const items = await service.listItems({
        principalType: "operator",
        principalId: "backup-restore",
        consumer: "backup-restore",
        purpose: "check usable provider credentials after restore",
        operator: true,
      });
      for (const item of items) {
        if (item.id) {
          vaultIds.add(item.id);
        }
      }
    } catch {
      // Unreadable vault -> vault-sourced credentials do not count as usable.
    }
    return hasUsableProviderCredentials(store.profiles, vaultIds, store.usageStats);
  } catch {
    return false;
  }
}

/**
 * True ONLY when an auto-created personal Notes workspace folder has zero
 * entries on disk (or does not exist yet). Fails closed (`false`) when the path
 * is missing or cannot be read.
 */
function isWorkspaceDirEmpty(localPath: string | null): boolean {
  if (!localPath || !localPath.trim()) {
    return false;
  }
  if (!existsSync(localPath)) {
    return true;
  }
  try {
    return readdirSync(localPath).length === 0;
  } catch {
    return false;
  }
}

/** The entries of a folder, or none when it does not exist. */
function listFolder(dir: string): string[] {
  try {
    return readdirSync(dir).toSorted();
  } catch {
    return [];
  }
}
