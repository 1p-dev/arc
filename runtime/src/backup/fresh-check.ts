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
// hosted sites, agent-built tools, installed hooks or plugins, A2A pairings or
// webhook endpoints of the operator's (config-declared webhooks follow the
// config the restore replaces).
//
// Strict, as ruled on 2026-09-30 (decision 1), and it says exactly what it
// found. Usage and logs from before the restore do not count: they are
// replaced.
//
// Plan: planning/backup-restore/full-export-import.md ("Restore", "Fresh, precisely").

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isManagedInfrastructureCredential } from "../agents/auth-profiles/credential-state.js";
import type { AuthProfileCredential } from "../agents/auth-profiles/types.js";
import { resolveEasyStateDir } from "../canon/paths.js";
import { loadConfig } from "../config/config.js";
import { getEasyDb } from "../easy-db/database.js";
import { getOrchestrationDb } from "../easy-db/orchestration-store.js";
import { HISTORY_READ_SERVICE_KEY_NAME, listApiKeys } from "../gateway/api-keys-store.js";
import { getTaggedLogger } from "../logging/tagged-log.js";
import { DEFAULT_PROJECT_ID, listProjects } from "../projects/store.js";
import { resolveConfigDir } from "../utils.js";
import { isPlatformManagedVaultItem } from "../vault/managed-items.js";
import type { VaultItemMetadata } from "../vault/types.js";
import { CENSUS_BOOT_DEFAULTS } from "./census.js";
import { censusKey, type FreshCheckFinding, type FreshCheckResult } from "./full-contracts.js";
import type { EntityType } from "./manifest.js";
import type { ListedEntity } from "./pack-types.js";
import { listConfiguredChannelAccounts } from "./restore-hold.js";

/** Entity types whose candidate lists the check reads: every type with a packer. */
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

/** Census keys of the stores the check reads, for the findings' areas. */
export const FRESH_CHECK_STORE_KEYS = {
  channels: censusKey({ kind: "configKey", key: "channels" }),
  providerAccounts: censusKey({ kind: "path", root: "home", path: "agents/default/agent/auth-profiles.json" }),
  apiKeys: censusKey({ kind: "table", database: "easy.db", table: "api_keys" }),
  vaultItems: censusKey({ kind: "path", root: "state", path: "vault.db" }),
  hostedSites: censusKey({ kind: "path", root: "state", path: "site-mounts.json" }),
  dynamicTools: censusKey({ kind: "path", root: "state", path: "dynamic-tools" }),
  installedHooks: censusKey({ kind: "path", root: "cfg", path: "hooks" }),
  installedPlugins: censusKey({ kind: "path", root: "cfg", path: "extensions" }),
  a2aPairings: censusKey({ kind: "table", database: "easy.db", table: "a2a_peers" }),
  webhookEndpoints: censusKey({ kind: "table", database: "orchestration.db", table: "webhook_endpoints" }),
} as const;

/** The stores the check reads besides the candidate lists, each answering the names it holds. */
const LISTED_STORES = [
  "hostedSites",
  "dynamicTools",
  "installedHooks",
  "installedPlugins",
  "a2aPairings",
  "webhookEndpoints",
] as const satisfies ReadonlyArray<keyof typeof FRESH_CHECK_STORE_KEYS>;

/** The runtime's own service keys, which a new tenant mints for itself. */
const RUNTIME_SERVICE_KEY_NAMES = new Set([HISTORY_READ_SERVICE_KEY_NAME]);

const MAX_EXAMPLES = 3;

/** What a Workspace candidate is matched by, besides its id. */
export interface WorkspaceFacts {
  slug: string | null;
  agentId: string | null;
  kind: string | null;
}

/** Where the check reads. Every reader has a default over the live stores; tests pass their own world. */
export interface FreshCheckSources {
  listCandidates: (type: EntityType, projectIds: readonly string[]) => Promise<ListedEntity[]>;
  workspaceFacts: () => Map<string, WorkspaceFacts>;
  projects: () => Array<{ id: string; name: string }>;
  channels: () => unknown;
  providerAccountIds: () => Promise<string[]>;
  apiKeys: () => Array<{ name: string; revokedAt: number | null }>;
  vaultItems: () => Promise<Array<{ title: string; metadata: VaultItemMetadata }>>;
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
}

const log = getTaggedLogger("backup-restore");

function patternMatches(pattern: string, value: string | null | undefined): boolean {
  if (!value) {
    return false;
  }
  if (!pattern.includes("*")) {
    return pattern === value;
  }
  const escaped = pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${escaped.join(".*")}$`).test(value);
}

/** True when a candidate is one of the census's boot defaults, matched by the field the default names. */
export function isBootDefault(
  type: EntityType,
  candidate: ListedEntity,
  workspaceFacts: Map<string, WorkspaceFacts>,
): boolean {
  return CENSUS_BOOT_DEFAULTS.some((entry) => {
    if (entry.entityType !== type) {
      return false;
    }
    switch (entry.by) {
      case "id":
        return patternMatches(entry.id, candidate.id);
      case "slug":
        // A Memory Space's entity id is its slug; a Workspace's slug is on its row.
        return patternMatches(
          entry.id,
          type === "workspace" ? (workspaceFacts.get(candidate.id)?.slug ?? null) : candidate.id,
        );
      case "ownerAgent": {
        const facts = type === "workspace" ? workspaceFacts.get(candidate.id) : undefined;
        return facts?.kind === "agent" && patternMatches(entry.id, facts.agentId);
      }
    }
    return false;
  });
}

function finding(area: FreshCheckFinding["area"], names: string[]): FreshCheckFinding {
  return { area, count: names.length, examples: names.slice(0, MAX_EXAMPLES) };
}

/** Runs the fresh check. */
export async function checkFresh(
  sources: Partial<FreshCheckSources> = {},
  now: () => Date = () => new Date(),
): Promise<FreshCheckResult> {
  const read = { ...defaultSources(), ...sources };
  const findings: FreshCheckFinding[] = [];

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
  const workspaceFacts = read.workspaceFacts();
  for (const type of FRESH_CHECK_ENTITY_TYPES) {
    const candidates = await read.listCandidates(type, projectIds);
    const beyond = candidates.filter((candidate) => !isBootDefault(type, candidate, workspaceFacts));
    if (beyond.length > 0) {
      findings.push(
        finding(
          { kind: "entity", entityType: type },
          beyond.map((candidate) => candidate.name || candidate.id),
        ),
      );
    }
  }

  const channelAccounts = listConfiguredChannelAccounts(read.channels());
  if (channelAccounts.length > 0) {
    findings.push(
      finding(
        { kind: "store", censusKey: FRESH_CHECK_STORE_KEYS.channels },
        channelAccounts.map((account) => `${account.channel} (${account.accountId})`),
      ),
    );
  }

  const providerAccounts = await read.providerAccountIds();
  if (providerAccounts.length > 0) {
    findings.push(finding({ kind: "store", censusKey: FRESH_CHECK_STORE_KEYS.providerAccounts }, providerAccounts));
  }

  const apiKeys = read
    .apiKeys()
    .filter((key) => key.revokedAt === null && !RUNTIME_SERVICE_KEY_NAMES.has(key.name))
    .map((key) => key.name);
  if (apiKeys.length > 0) {
    findings.push(finding({ kind: "store", censusKey: FRESH_CHECK_STORE_KEYS.apiKeys }, apiKeys));
  }

  const vaultItems = (await read.vaultItems())
    .filter((item) => !isPlatformManagedVaultItem(item.metadata))
    .map((item) => item.title);
  if (vaultItems.length > 0) {
    findings.push(finding({ kind: "store", censusKey: FRESH_CHECK_STORE_KEYS.vaultItems }, vaultItems));
  }

  for (const store of LISTED_STORES) {
    const names = await read[store]();
    if (names.length > 0) {
      findings.push(finding({ kind: "store", censusKey: FRESH_CHECK_STORE_KEYS[store] }, names));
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
      const rows = getOrchestrationDb().prepare("SELECT id, slug, agentId, kind FROM workspaces").all() as Array<{
        id: string;
        slug: string | null;
        agentId: string | null;
        kind: string | null;
      }>;
      return new Map(rows.map((row) => [row.id, { slug: row.slug, agentId: row.agentId, kind: row.kind }]));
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
    apiKeys: () => listApiKeys().map((key) => ({ name: key.name, revokedAt: key.revokedAt })),
    vaultItems: async () => {
      const { getVaultService } = await import("../vault/runtime.js");
      try {
        const service = await getVaultService();
        const items = await service.listItems({
          principalType: "operator",
          principalId: "backup-restore",
          consumer: "backup-restore",
          purpose: "fresh check before a full restore",
          operator: true,
        });
        return items.map((item) => ({ title: item.metadata.title, metadata: item.metadata }));
      } catch (error) {
        // A locked vault holds nothing a restore could collide with, and the
        // vault half of the restore refuses on its own when it cannot write.
        log.warn({ evt: "fresh-check-vault-unreadable", error: String(error) }, "vault not readable; counted as empty");
        return [];
      }
    },
    hostedSites: () => {
      let registry: unknown;
      try {
        registry = JSON.parse(readFileSync(join(resolveEasyStateDir(), "site-mounts.json"), "utf-8"));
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
        getEasyDb().prepare("SELECT peer_id, label FROM a2a_peers WHERE is_self = 0").all() as Array<{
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
  };
}

/** Provider accounts the operator connected: every auth profile but the platform's own infrastructure keys. */
export function operatorProviderAccountIds(profiles: Record<string, AuthProfileCredential>): string[] {
  return Object.entries(profiles)
    .filter(([, credential]) => !isManagedInfrastructureCredential(credential))
    .map(([id]) => id);
}

/** The entries of a folder, or none when it does not exist. */
function listFolder(dir: string): string[] {
  try {
    return readdirSync(dir).toSorted();
  } catch {
    return [];
  }
}
