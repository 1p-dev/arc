// The census: one owner for every store a Player One instance keeps.
//
// A full backup is an allow-list engine, and an allow-list forgets new stores
// by default. This file is what keeps it complete: every top-level entry of the
// three data roots, every entry under `state/agents/<id>/`, every table of the
// two databases whose tables are owned one by one, and every top-level config
// key has exactly one entry here, naming its owner and why. `census.test.ts`
// enumerates the real stores (the boot-matrix fixtures, a freshly booted
// tenant's tree, the live databases, the config schema) and fails CI when one
// has no entry, so adding a store is one line here, and the new store travels.
//
// Owners:
// - `packer`: an existing workbench packer carries it (`pack.ts`).
// - `projectGraph`: the master manifest's project graph carries it (`scope.ts`).
// - `instance`: the `instance` packer carries it (`pack-instance.ts`): files and
//   folders as they are, databases as `backup()` snapshots (`snapshot`), tables
//   as row dumps, config keys in `instance/config.json`.
// - `rebuild`: derived data the target regenerates.
// - `keepTarget`: instance-bound; the target keeps its own.
// - `leave`: in flight on the source, or not the customer's data.
//
// `secret` means carried only when "Include secrets" is ticked; unticked, the
// store is left out and named in the bundle's `omitted.secretStores`.
//
// `customerContent` marks an `instance` store whose files the customer or their
// agents made (a hosted site's build) or vendored (a plugin's or a hook pack's
// `node_modules`), as opposed to a store the runtime writes. A secrets-off
// backup's token scan lists a credential's shape there as a warning, like a
// workspace file, where in a system store it fails the backup (`token-scan.ts`,
// ruled 2026-10-01): minified bundles and vendored packages are full of strings
// that look like keys, and a false positive must never block a backup. A
// plugin's or a hook's own code and state stay system stores. The packer
// downgrades only a file it has opened and checked (`pack-instance.ts`).
//
// Roots come from the canon resolvers: `state` is `resolvePlayerOneStateDir()`,
// `home` is `resolvePlayerOneConfigHome()`, `cfg` is `resolveConfigDir()` (the state
// dir when `PLAYER_ONE_STATE_DIR` is set, the config home otherwise). On bare metal
// all three are one directory; the most specific entry wins wherever two roots
// meet (`resolveCensusPathOwner`).
//
// Plan: private-repo/1p/plans/backup-restore/sections/03-full-export-import.md, "The census and the
// inventory".

import { SEEDED_HARNESS_AGENTS } from "../agents/agent-harness/seeded.js";
import { BUILTIN_PROFILES } from "../agents/registry/builtin-profiles.js";
import { CONTACT_AVATAR_KEY_PREFIX } from "../flowdown/runtime/contact-avatar-key.js";
import { MAIN_CONTACT_LIST_ID } from "../flowdown/runtime/types.js";
import { HISTORY_READ_SERVICE_KEY_NAME } from "../gateway/api-keys-store.js";
import { ALL_AGENTS_FILENAME, HARNESS_AGENTS_FILENAME } from "../instructions/locations.js";
import { CORE_PRIMARY_MEMORY_IDENTITIES } from "../knowledge/memory-system-primary.js";
import { ACCOUNT_MEMORY_SPACE_KINDS_SQL } from "../memory-space-registry/kinds.js";
import { JOURNAL_DB_FILENAME } from "../player-one-db/journal-store-path.js";
import { ORCHESTRATION_DB_DIRNAME, ORCHESTRATION_DB_FILENAME } from "../player-one-db/orchestration-store-path.js";
import type { CensusBootDefault, CensusEntry, InstanceRoot, RowDumpDatabase } from "./full-contracts.js";
import { INSTANCE_ARCHIVE_PATHS, censusKey, isSafeRelativePath } from "./full-contracts.js";
import type { EntityType } from "./manifest.js";

type Reason = string;

/** The data roots an archive path may name. */
const INSTANCE_ROOTS: ReadonlySet<string> = new Set<InstanceRoot>(["state", "home", "cfg"]);

function carry(
  root: InstanceRoot,
  path: string,
  reason: Reason,
  options: { secret?: boolean; customerContent?: boolean } = {},
): CensusEntry {
  return {
    store: { kind: "path", root, path },
    owner: "instance",
    secret: options.secret ?? false, // secret-scan-ok: a flag or field name, not a credential
    ...(options.customerContent ? { customerContent: true } : {}),
    reason,
  };
}

function snapshot(root: InstanceRoot, path: string, reason: Reason, options: { secret?: boolean } = {}): CensusEntry {
  return {
    store: { kind: "path", root, path },
    owner: "instance",
    snapshot: true,
    secret: options.secret ?? false, // secret-scan-ok: a flag or field name, not a credential
    reason,
  };
}

function packedBy(root: InstanceRoot, path: string, packer: EntityType, reason: Reason): CensusEntry {
  return { store: { kind: "path", root, path }, owner: "packer", packer, secret: false, reason };
}

function pathOwner(
  owner: "rebuild" | "keepTarget" | "leave",
  root: InstanceRoot,
  path: string,
  reason: Reason,
): CensusEntry {
  return { store: { kind: "path", root, path }, owner, secret: false, reason };
}

type TableOwner =
  | { owner: "packer"; packer: EntityType }
  | { owner: "projectGraph" }
  | { owner: "instance"; filter?: string; secret?: boolean }
  | { owner: "rebuild" }
  | { owner: "keepTarget" }
  | { owner: "leave" };

function table(database: RowDumpDatabase, name: string, owner: TableOwner, reason: Reason): CensusEntry {
  const store = { kind: "table" as const, database, table: name };
  switch (owner.owner) {
    case "packer":
      return { store, owner: "packer", packer: owner.packer, secret: false, reason };
    case "instance":
      return {
        store,
        owner: "instance",
        ...(owner.filter ? { filter: owner.filter } : {}),
        secret: owner.secret ?? false, // secret-scan-ok: a flag or field name, not a credential
        reason,
      };
    default:
      return { store, owner: owner.owner, secret: false, reason };
  }
}

function configKey(
  key: string,
  owner: "instance" | "keepTarget" | "leave",
  reason: Reason,
  options: { secret?: boolean } = {},
): CensusEntry {
  return { store: { kind: "configKey", key }, owner, secret: options.secret ?? false, reason }; // secret-scan-ok: a flag or field name, not a credential
}

const MARKER = "A boot or migration marker of this instance; the target's own boot decides it.";
const LIVE_DB_FILE =
  "Part of a live SQLite file (write-ahead log or shared memory); the database is carried as a whole.";
const PER_TABLE = "Owned table by table below (`table:` entries); never copied as a file.";
const ORCHESTRATION_DB = `${ORCHESTRATION_DB_DIRNAME}/${ORCHESTRATION_DB_FILENAME}`;
/** The state dir's migration-marker folder; named once here so the census reads as a store list, not a marker writer. */
const MIGRATION_MARKERS_DIR = "migrations";

/** Chromium's on-device models and components in a profile's user-data folder, downloaded again on demand. */
const CHROMIUM_DOWNLOADS = [
  "OptGuideOnDeviceModel",
  "OptGuideOnDeviceClassifierModel",
  "OnDeviceHeadSuggestModel",
  "SODA",
  "SODALanguagePacks",
  "screen_ai",
  "TranslateKit",
  "WasmTtsEngine",
  "WidevineCdm",
  "Safe Browsing",
] as const;

/** Caches and Chromium's own reports at the top of a user-data folder. */
const CHROMIUM_CACHES = [
  "component_crx_cache",
  "extensions_crx_cache",
  "GrShaderCache",
  "GraphiteDawnCache",
  "ShaderCache",
  "GPUPersistentCache",
  "Crashpad",
  "BrowserMetrics",
  "BrowserMetrics-spare.pma",
] as const;

/** Caches inside each profile folder of a user-data folder (`Default`, `Profile 1`). */
const CHROMIUM_PROFILE_CACHES = [
  "Cache",
  "Code Cache",
  "GPUCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "Service Worker/ScriptCache",
] as const;

/** Where the two row-dump databases live, relative to the state root. */
export const ROW_DUMP_DATABASE_PATHS: Readonly<Record<RowDumpDatabase, string>> = {
  "1p.db": "1p.db",
  "orchestration.db": ORCHESTRATION_DB,
};

/** Contacts the contact-list packer does not carry: those whose list no longer exists. */
const CONTACTS_IN_NO_LIST = "listId NOT IN (SELECT id FROM contact_lists)";

/**
 * API keys a backup carries: the customer's, never the runtime's own service
 * key, which the target's boot provisions for itself, and never a seat key: a
 * harness session's lasts only as long as the source's gateway holds it, and
 * once carried it would be an ordinary key the target's operator could reissue.
 */
export const API_KEYS_CARRIED = `name <> '${HISTORY_READ_SERVICE_KEY_NAME.replaceAll("'", "''")}' AND id NOT IN (SELECT key_id FROM seat_keys)`;

/** A2A peers a backup carries: the paired instances, never this instance's own identity row. */
export const A2A_PEERS_CARRIED = "is_self = 0";

/**
 * Machines a backup carries: the servers reached over SSH, never the installation's own machine, whose
 * record (what is installed, how much room) describes the source host and is wrong on the target.
 */
export const MACHINES_CARRIED = "kind <> 'local'";
/** The memory spaces a full backup carries: those connected from an account, repository spaces among them. */
export const MEMORY_SPACES_CARRIED = ACCOUNT_MEMORY_SPACE_KINDS_SQL;

export const CENSUS: readonly CensusEntry[] = [
  // -------------------------------------------------------------------------
  // state/: the config file and its ring
  // -------------------------------------------------------------------------
  pathOwner(
    "leave",
    "state",
    "1p.json",
    "The live config travels key by key (the `config:` entries) in instance/config.json, never as a file, so its instance-bound keys stay on the target.",
  ),
  pathOwner("leave", "state", "1p.json.*", "The config backup ring and last-good copies; the target keeps its own."),
  pathOwner("leave", "state", "config-backups", "Gateway config backups; the target keeps its own."),
  pathOwner(
    "leave",
    "state",
    "player-one-agents-backup.json",
    "The agent-files migration's safety copy of the old agents list.",
  ),
  pathOwner("leave", "state", "player-one-agents-backup.json.*", "The agent-files migration's pending copy."),

  // -------------------------------------------------------------------------
  // state/: markers and caches
  // -------------------------------------------------------------------------
  pathOwner("keepTarget", "state", ".*.done", MARKER),
  pathOwner("keepTarget", "state", ".setup-done", MARKER),
  pathOwner("keepTarget", "state", ".player-one-volume-ownership-*", MARKER),
  pathOwner("keepTarget", "state", MIGRATION_MARKERS_DIR, MARKER),
  pathOwner("leave", "state", ".node-compile-cache", "Node's compile cache."),
  pathOwner("leave", "state", ".restore", "A restore's own staging and journal; never backed up."),
  pathOwner("leave", "state", ".trash", "Deleted items awaiting purge."),
  pathOwner("leave", "state", "cache", "Caches the runtime refills."),
  packedBy(
    "state",
    "chat-pictures",
    "chat",
    "The images of chats' own pictures travel beside each chat's bundle and are checked and re-encoded on the way in, never as files of the instance part.",
  ),
  pathOwner("leave", "state", "logs", "Operational logs."),
  pathOwner(
    "leave",
    "state",
    "run-notices",
    "Outstanding run-notice URLs, one-use credentials bound to this instance's sessions (`run-notice/url-file.ts`); never backed up.",
  ),
  pathOwner("leave", "state", "oauth-debug*.log", "An OAuth debug log."),
  pathOwner("leave", "state", "resource-monitor", "Resource history and pressure samples of this machine."),
  pathOwner("leave", "state", "boot-cpu-record.json", "This machine's record of its own boots' CPU time."),
  pathOwner("leave", "state", "catalog", "The model catalogue cache: each instance fetches and verifies its own."),
  pathOwner(
    "leave",
    "state",
    "updates",
    "The signed updates feed cache and prompt snooze state: each installation checks and verifies its own.",
  ),
  carry(
    "state",
    "inbound-media-note-cutover.json",
    "When the runtime stopped writing the inbound media note: carried with the chats, so the restored instance reads back only the rows its source wrote before then.",
  ),
  carry(
    "state",
    "inbound-media-context-cutover.json",
    "When the runtime stopped putting extracted document text and media descriptions in the sender's message: carried with the chats, so the restored instance reads back only the rows its source wrote before then.",
  ),
  carry(
    "state",
    "inbound-media-voice-cutover.json",
    "When the runtime stopped keeping the channel's envelope and placeholder after a transcribed channel voice note: carried with the chats, so the restored instance reads back only the rows its source wrote before then.",
  ),
  carry(
    "state",
    "system-events-prefix-cutover.json",
    "When the runtime stopped putting queued system events at the head of the sender's message: carried with the chats, so the restored instance reads back only the rows its source wrote before then.",
  ),
  // The site's instruction files (`instructions/store.ts`, beside the state root): the operator's own words to every
  // agent and to every harness agent. A fresh tenant writes the harness practices once
  // (`migrations/2026-11-21-harness-agents-practices.ts`), and the boot matrix's census.fresh-tree check failed on it on
  // 25 Nov 2026; the site file is written only when the operator edits it. Both are carried, so a restored instance
  // keeps what its operator wrote, and an emptied practices file stays empty.
  carry(
    "state",
    ALL_AGENTS_FILENAME,
    "The site-wide instructions every agent is handed, as the operator wrote them: carried, so the restored instance hands the same.",
  ),
  carry(
    "state",
    HARNESS_AGENTS_FILENAME,
    "The practices every harness agent is handed, as the operator left them (edited or emptied): carried, so the restored instance hands the same.",
  ),
  carry(
    "state",
    "main-chat-links.json",
    "The channel senders the operator explicitly unlinked from an agent's main chat: carried with the bindings, so they stay unlinked on the restored instance.",
  ),
  pathOwner("leave", "state", "active-runs.json", "Live run state."),
  pathOwner("leave", "state", "restart-sentinel.json", "Live restart state."),
  pathOwner(
    "leave",
    "state",
    "compactions-refused-at-restart.json",
    "Compactions the last stop refused, asked for again after the next start.",
  ),
  pathOwner(
    "leave",
    "state",
    "compactions-refused-at-restart.json.*",
    "The temp file of a save of the compactions a stop refused.",
  ),
  pathOwner(
    "leave",
    "state",
    "permission-requests-pending.json",
    "In-flight permission approval cards awaiting an operator answer.",
  ),
  pathOwner(
    "leave",
    "state",
    "permission-requests-pending.json.*",
    "The temp file of a pending permission-request save in flight.",
  ),
  pathOwner("leave", "state", "take-on-cards.json", "In-flight pending turn-on cards awaiting an operator answer."),
  pathOwner("leave", "state", "take-on-cards.json.*", "The temp file of a waiting take-on card save in flight."),
  pathOwner(
    "leave",
    "state",
    "antigravity-quota.json*",
    // No build writes it since the rest moved onto the account's usage cooldown (A-1127); an older build's copy may remain.
    "An older build's Antigravity CLI quota file, no longer read or written: the account's own usage cooldown holds the rest.",
  ),
  pathOwner("leave", "state", "delivery-queue", "The outbound delivery queue, in flight on the source."),
  pathOwner("leave", "state", "subagents", "Live sub-agent run registry."),
  pathOwner("leave", "state", "sandbox", "The sandbox container and browser registries of this machine."),
  pathOwner("leave", "state", "sandboxes", "Sandbox scratch trees of this machine."),
  pathOwner("leave", "state", "npm-cache", "A package cache."),
  pathOwner("leave", "state", "plugin-runtimes", "Plugin runtime scratch, rebuilt by the plugins that own it."),
  pathOwner("leave", "state", "fold-unindexed-notices.json", "Transient notices about Fold indexing."),
  pathOwner(
    "keepTarget",
    "state",
    "provider-readd-notice.json",
    "What this instance's re-add check last announced in its bell; the target's check announces its own.",
  ),
  pathOwner(
    "keepTarget",
    "state",
    "new-models-notice.json",
    "The catalogue models this instance's new-models notice already announced in its bell; the target's notice keeps its own.",
  ),
  pathOwner(
    "keepTarget",
    "state",
    "router-model-lists.json",
    "Each account's last model list from a router that lists per key; the target's discovery reads its own accounts' lists.",
  ),
  pathOwner(
    "keepTarget",
    "state",
    "routable-keys-notice.json",
    "The accounts this instance's routable-keys notice already asked the operator to place; the target asks about its own.",
  ),
  pathOwner(
    "keepTarget",
    "state",
    "store-strip-notice.json",
    "The legacy-CLI auth-store strip alerts this instance already sent to its operator; the target tracks its own.",
  ),
  pathOwner(
    "keepTarget",
    "state",
    "call-answers-upgrade.json",
    "Whether this instance's call-answers upgrade has run, and the bell lines it still owes; the target runs and announces its own, so a restored copy never stops it.",
  ),

  // -------------------------------------------------------------------------
  // state/: databases
  // -------------------------------------------------------------------------
  pathOwner("leave", "state", "1p.db", PER_TABLE),
  pathOwner("leave", "state", "1p.db-*", LIVE_DB_FILE),
  // The arc journal (private-repo/1p/plans/arc/PLAN.md, "The journal"): its newest
  // 50,000 entries of live work, for overview and recovery on this instance: about
  // 55 MB for typical entries, more when entries carry long notes and many paths. The
  // work itself travels with the sessions and their transcripts.
  pathOwner(
    "leave",
    "state",
    JOURNAL_DB_FILENAME,
    "The arc journal, a rolling record of the newest 50,000 entries of live work on this instance.",
  ),
  pathOwner("leave", "state", `${JOURNAL_DB_FILENAME}-*`, LIVE_DB_FILE),
  pathOwner(
    "leave",
    "state",
    ORCHESTRATION_DB_DIRNAME,
    "The orchestration data directory: the workbench's own exports and imports, flow scratchpads, temporary files.",
  ),
  pathOwner("leave", "state", ORCHESTRATION_DB, PER_TABLE),
  pathOwner("leave", "state", `${ORCHESTRATION_DB}-*`, LIVE_DB_FILE),
  packedBy("state", "sessions.db", "chat", "Each chat's runtime row travels with the chat packer."),
  pathOwner("leave", "state", "sessions.db-*", LIVE_DB_FILE),
  snapshot(
    "state",
    "usage.db",
    "Usage history, carried as a snapshot with internal usage_events.served_model cleared on export.",
  ),
  pathOwner("leave", "state", "usage.db-*", LIVE_DB_FILE),
  snapshot("state", "providers.db", "Provider connections and their order."),
  pathOwner("leave", "state", "providers.db-*", LIVE_DB_FILE),
  snapshot("state", "routing.db", "The model router's lists, rules, account pools, agent pools and settings."),
  pathOwner("leave", "state", "routing.db-*", LIVE_DB_FILE),
  snapshot("state", "team-chat.db", "Team chat threads and posts."),
  pathOwner("leave", "state", "team-chat.db-*", LIVE_DB_FILE),
  snapshot(
    "state",
    "phone-lines.db",
    "Phone lines and call history. Secret: a line's control headers can carry the provider's own key, and a line registered before the vault keeps its webhook secret in plain text. Without secrets a line could not answer anyway (its key is a secret API key and a vault item), so it is registered again; with them, restored lines arrive paused.",
    { secret: true },
  ),
  pathOwner("leave", "state", "phone-lines.db-*", LIVE_DB_FILE),
  {
    store: { kind: "path", root: "state", path: "vault.db" },
    owner: "instance",
    secret: true,
    reason:
      "Vault items and grants, exported item by item through the vault's own call (`instance-vault.ts`) and imported through `VaultStore.importItem`; never a file copy, and the key ring never travels.",
  },
  pathOwner("leave", "state", "vault.db-*", LIVE_DB_FILE),
  pathOwner(
    "rebuild",
    "state",
    "memory",
    "The retired per-agent memory search indexes (removed 2026-11-15): nothing reads them, so a backup leaves them out, and they stay on disk.",
  ),

  // -------------------------------------------------------------------------
  // state/: agents, flows, projects
  // -------------------------------------------------------------------------
  pathOwner("leave", "state", "agents", "Per-agent state; each entry under agents/<id>/ is owned below."),
  pathOwner("leave", "state", "agents/.*", "Per-agent migration markers."),
  packedBy("state", "agents/*/agent.json", "agent", "The agent's registration."),
  packedBy("state", "agents/*/profile.json", "agent", "The agent's capability profile."),
  packedBy("state", "agents/*/sessions", "chat", "Transcripts and the per-agent session store travel with each chat."),
  pathOwner(
    "keepTarget",
    "state",
    "agents/*/agent",
    "The agent's runtime dir: links to the canonical auth store and a derived models.json, which the target's boot makes.",
  ),
  pathOwner("leave", "state", "agents/*/*.lock.sqlite", "An auth-store lock file."),
  pathOwner("rebuild", "state", "agents/*/qmd", "The agent's QMD index."),
  pathOwner("rebuild", "state", "agents/*/memory", "The agent's memory index."),
  packedBy("state", "flowdown-builds", "flow", "Compiled flow builds travel with their flow."),
  packedBy("state", "projects", "projectSkill", "Project skill libraries (`projects/<id>/{skills,skill-data}`)."),
  packedBy(
    "state",
    "workspace",
    "workspace",
    "The default agent's fallback workspace; its files travel with its workspace.",
  ),
  packedBy("state", "workspace-*", "workspace", "An agent's fallback workspace; its files travel with its workspace."),
  pathOwner("rebuild", "state", "skill-catalog", "The skill catalogue, rebuilt from the installed skills."),

  // -------------------------------------------------------------------------
  // state/: small JSON stores and settings
  // -------------------------------------------------------------------------
  carry("state", ".env", "Environment variables the instance loads at boot.", { secret: true }),
  carry("state", "operator.json", "The operator's own channel identities."),
  carry("state", "site-settings.json", "Site name, description and brand images."),
  carry("state", "branding", "Logos and the web manifest."),
  carry("state", "chat-meaning.json", "Search chats by meaning: the switch, and the model its vectors are bound to."),
  pathOwner("leave", "state", "chat-meaning.json.*", "The temp file of a save in flight."),
  carry("state", "plugin-state.json", "Per-agent tool settings."),
  pathOwner("leave", "state", "plugin-state.json.*", "The write lock and temp file of a save in flight."),
  carry("state", "dynamic-tools", "Agent-built tools."),
  carry("state", "tool-secrets.json", "Dynamic tool secrets awaiting import into the vault.", { secret: true }),
  carry(
    "state",
    "site-mounts.json",
    "Hosted sites; each site's id is its access link, so it travels only with secrets. Paths are rewritten to the target's roots on restore.",
    { secret: true },
  ),
  carry("state", "canvas", "Hosted canvas pages and the sites agents build there, minified bundles included.", {
    customerContent: true,
  }),

  // -------------------------------------------------------------------------
  // state/: channels
  // -------------------------------------------------------------------------
  carry("state", "telegram", "Telegram offsets, thread bindings and menus."),
  carry("state", "discord", "Discord thread bindings and picker preferences."),
  carry("state", "matrix", "Matrix bot storage."),
  carry("state", "matrix/accounts/*/*/*/crypto*", "The Matrix end-to-end crypto store.", { secret: true }),
  carry("state", "matrix/accounts/*/*/*/recovery-key.json", "The Matrix secret-storage recovery key.", {
    secret: true,
  }),
  carry("state", "matrix/crypto*", "The Matrix crypto store and its snapshot from before per-account storage.", {
    secret: true,
  }),
  carry("state", "nostr", "Nostr relay state."),
  carry("state", "nextcloud-talk", "Nextcloud Talk replay guard."),
  carry("state", "email-channel", "Email channel state."),
  carry("state", "zalouser", "Zalo channel state."),
  carry("state", "msteams-conversations.json", "Microsoft Teams conversation references."),

  // -------------------------------------------------------------------------
  // state/: credentials and logins (secret)
  // -------------------------------------------------------------------------
  carry("state", "credentials", "Channel sessions (WhatsApp among them), OAuth and provider tokens.", { secret: true }),
  carry("state", "credentials/*-allowFrom.json", "Channel allow-lists: access policy, not secrets."),
  pathOwner("keepTarget", "state", "credentials/gateway-cli-token", "The gateway's own CLI token."),
  carry("state", "claude", "Claude Code harness login.", { secret: true }),
  carry("state", "codex", "Codex harness login.", { secret: true }),
  // A routed harness's own home of Arc's (`<state>/<harness>/arc-endpoint`, the acpx plugin's `endpoint-home.ts`): its
  // settings, which name the endpoint and hold no key, and its sessions, so a resumed session finds them. Secret as
  // Codex's is: the sessions hold tool output, and the harness's own login file sits there once someone signs it in.
  carry("state", "kimi", "Kimi Code's home for sessions routed through Arc's endpoint, and their history.", {
    secret: true,
  }),
  // GitHub Copilot CLI's homes (`COPILOT_HOME`): its settings home of Arc's behind the endpoint (`arc-endpoint`) and an
  // older build's own sign-in home (`own`), each with its config, session state and session store. Secret: the
  // sessions hold tool output, and a `copilot login` can keep its GitHub sign-in there where no keychain is.
  carry(
    "state",
    "copilot",
    "GitHub Copilot CLI's home for sessions routed through Arc's endpoint, and an older build's own sign-in home, with their sessions.",
    { secret: true },
  ),
  carry("state", "gws", "Google Workspace CLI login.", { secret: true }),
  carry("state", "rclone", "Cloud sync remotes (`rclone.conf`).", { secret: true }),
  pathOwner("leave", "state", "rclone/.cache", "rclone's cache."),
  pathOwner(
    "keepTarget",
    "state",
    "service-credentials",
    "The runtime's own service keys (the search indexer's history reader), provisioned by the target's boot against its own API key row.",
  ),

  // -------------------------------------------------------------------------
  // state/: instance-bound
  // -------------------------------------------------------------------------
  pathOwner(
    "keepTarget",
    "state",
    "devices",
    "Paired devices; keeping the target's keeps the operator doing the restore signed in.",
  ),
  pathOwner("keepTarget", "state", "nodes", "Paired nodes of this machine."),
  pathOwner("keepTarget", "state", "node.json", "This machine's node-host identity."),
  pathOwner("keepTarget", "state", "identity", "The gateway's device identity."),
  pathOwner("keepTarget", "state", "vault-installation.json", "The vault installation record of this machine."),
  pathOwner("keepTarget", "state", "vault-keys", "The vault key ring; it never travels."),
  pathOwner("keepTarget", "state", "a2a", "The A2A tree; the identity and the shared picture store are owned below."),
  // The shared picture store holds two kinds of file, split by one rule
  // (`isContactAvatarKey`, flowdown/runtime/contact-avatar-key.ts): a
  // contact's own picture travels with its contact (operator ruling,
  // 2026-10-27), and everything else is a cache the target fills again.
  pathOwner(
    "keepTarget",
    "state",
    "a2a/shared-avatars",
    "Pictures this instance fetches again by itself: peers' pictures and share-link previews.",
  ),
  packedBy(
    "state",
    `a2a/shared-avatars/${CONTACT_AVATAR_KEY_PREFIX}*`,
    "contactList",
    "A contact's own picture (an agent card's, the operator card's, one the operator gave): it travels beside its contact list's bundle and is re-encoded on the way in, never as a file of the instance part.",
  ),
  // Ruling 7 of the sharing round (2026-10-26): the identity travels, so a
  // restore keeps every share's roster and every pairing on the key they name.
  // Carried only with secrets, like every other private key: a secrets-off
  // backup leaves it behind, and the Finish checklist says what that costs.
  carry(
    "state",
    "a2a/identity.json",
    "This instance's A2A identity key; shares and pairings name it (sharing ruling 7).",
    { secret: true },
  ),
  pathOwner("leave", "state", "sharing", "The sharing tree; its named entries are owned below."),
  carry(
    "state",
    "machines",
    "A known_hosts file for each server in the machines list, the host key its first connection recorded (accept-new); it travels with the table, so a restored server is still checked against the key already seen.",
  ),
  pathOwner("leave", "state", "sharing/outbox", "Send snapshots, alive only for their transfer (D15)."),
  pathOwner(
    "leave",
    "state",
    "sharing/readonly",
    "Read-only copies' snapshots, served by link from this instance's own address.",
  ),
  carry("state", "sharing/link-secret", "The secret every share link is derived from; travels with the identity.", {
    secret: true,
  }),
  pathOwner(
    "keepTarget",
    "state",
    "runtime-principals",
    "Homes, SSH keys and UID registry of the retired per-agent runtime principals (ocr-*, unused since 0.3.206); never carried, and named so older volumes that still hold them do not list them as unclassified. Goes when no tenant holds the tree.",
  ),
  pathOwner(
    "leave",
    "state",
    "tools",
    "Installed tools (decision 2): listed on the Finish setting up checklist, not copied.",
  ),

  // -------------------------------------------------------------------------
  // cfg/: resolveConfigDir()
  // -------------------------------------------------------------------------
  pathOwner("leave", "cfg", "cron", "The scheduler's working files; jobs and run history are owned below."),
  packedBy("cfg", "cron/jobs.json", "scheduledTask", "Scheduled tasks."),
  carry("cfg", "cron/runs", "Scheduled task run history."),
  carry("cfg", "hooks", "Installed hooks: their handlers and settings are scanned as a system store."),
  carry(
    "cfg",
    "hooks/*/node_modules",
    "A hook pack's vendored packages: third-party code whose fixtures look like keys.",
    { customerContent: true },
  ),
  carry("cfg", "extensions", "Installed plugins: their own code and state are scanned as a system store."),
  carry(
    "cfg",
    "extensions/*/node_modules",
    "A plugin's vendored packages: third-party code whose fixtures look like keys.",
    { customerContent: true },
  ),
  pathOwner("leave", "cfg", "mpm", "Plugin manager working files."),
  carry("cfg", "mpm/plugins.json", "The plugin manager's install list."),
  carry("cfg", "settings", "Speech settings (`settings/tts.json`)."),
  pathOwner("leave", "cfg", "browser", "Managed browser working files; profiles are owned below."),
  carry("cfg", "browser/*/user-data", "Browser profiles and their signed-in sessions.", { secret: true }),
  // Inside a profile, what Chromium downloads or rebuilds by itself travels in
  // no backup. The on-device model alone was 2.36 GB on a live instance, a
  // part over the 1 GB a move sends. The profile's own state (cookies, logins,
  // site storage, extensions, settings) travels with the profile.
  ...CHROMIUM_DOWNLOADS.map((path) =>
    pathOwner(
      "leave",
      "cfg",
      `browser/*/user-data/${path}`,
      "A model or component Chromium downloads again by itself when it needs it.",
    ),
  ),
  ...CHROMIUM_CACHES.map((path) =>
    pathOwner(
      "leave",
      "cfg",
      `browser/*/user-data/${path}`,
      "A cache Chromium rebuilds by itself: compiled shaders, downloaded packages, its own crash reports and metrics.",
    ),
  ),
  ...CHROMIUM_PROFILE_CACHES.map((path) =>
    pathOwner(
      "leave",
      "cfg",
      `browser/*/user-data/*/${path}`,
      "A profile's HTTP, script and GPU caches, which pages fill again as they load.",
    ),
  ),
  pathOwner("leave", "cfg", "media", "Inbound media cache, pruned by age; chat attachments travel with their chat."),
  pathOwner("keepTarget", "cfg", "gateway", "This machine's gateway TLS material."),
  pathOwner("keepTarget", "cfg", "dns", "This machine's wide-area DNS zone."),
  pathOwner("leave", "cfg", "tools", "Installed tools (decision 2)."),

  // -------------------------------------------------------------------------
  // home/: resolvePlayerOneConfigHome()
  // -------------------------------------------------------------------------
  pathOwner("keepTarget", "home", ".player-one-volume-ownership-*", MARKER),
  pathOwner(
    "keepTarget",
    "home",
    "1p.json",
    "A compatibility link to the live config, or on older tenants the search indexer's own tree; the target keeps its own.",
  ),
  packedBy(
    "home",
    "workspaces",
    "workspace",
    "Workspace files travel with their workspace; per-agent skills with their agent.",
  ),
  packedBy(
    "home",
    "workspace",
    "workspace",
    "The default agent's older workspace; its files travel with its workspace.",
  ),
  packedBy("home", "workspace-*", "workspace", "An agent's older workspace; its files travel with its workspace."),
  packedBy("home", "custom-skills", "skill", "Shared custom skills and system skill notes."),
  pathOwner("leave", "home", "skills", "Bundled skills, synced into place every boot."),
  pathOwner(
    "leave",
    "home",
    "skills-installed.json",
    "What the boot's skill sync installed in this home's skill folders; it shares their fate.",
  ),
  pathOwner("leave", "home", "skills-*", "Bundled role skills, synced every boot."),
  pathOwner("leave", "home", "skill-data", "Bundled skill data, synced every boot."),
  pathOwner("leave", "home", "agents", "Per-agent auth links; the canonical auth store is owned below."),
  carry(
    "home",
    "agents/default/agent/auth-profiles.json",
    "The canonical auth store: provider accounts with values redacted and vault references intact unless secrets are ticked.",
  ),
  pathOwner(
    "rebuild",
    "home",
    "agents/default/agent/auth-profiles.arc.json",
    "Non-secret Arc sections and machine sign-ins sidecar; rebuilt on the next auth store save.",
  ),
  pathOwner("leave", "home", "agents/default/agent/*.lock.sqlite", "An auth-store lock file."),
  carry("home", "credentials", "Legacy credentials folder.", { secret: true }),
  carry("home", "exec-approvals.json", "Exec approval rules."),
  pathOwner("keepTarget", "home", "vault-keys", "The vault key ring; it never travels."),
  pathOwner("rebuild", "home", "memory", "Older memory indexes."),
  pathOwner("leave", "home", ".trash", "Deleted items awaiting purge."),
  pathOwner("leave", "home", "logs", "Operational logs."),

  // -------------------------------------------------------------------------
  // 1p.db tables
  // -------------------------------------------------------------------------
  table("1p.db", "projects", { owner: "projectGraph" }, "Projects travel in the manifest's project graph."),
  table("1p.db", "project_links", { owner: "projectGraph" }, "Project memberships travel in the project graph."),
  table("1p.db", "global_links", { owner: "projectGraph" }, "Global links travel in the project graph."),
  table(
    "1p.db",
    "project_knowledge_settings",
    { owner: "projectGraph" },
    "Each project's knowledge pass-on and inherited-access exceptions travel in the project graph.",
  ),
  table(
    "1p.db",
    "fold_sources",
    { owner: "projectGraph" },
    "Fold bindings travel as portable intent and are rebuilt on the target's Fold.",
  ),
  table(
    "1p.db",
    // search-scope-allow: the census names the table's owner for a backup; it reads no row and decides no search.
    "project_fold_sources",
    { owner: "projectGraph" },
    "Project Fold sources travel in the project graph.",
  ),
  table(
    "1p.db",
    "session_index",
    { owner: "packer", packer: "chat" },
    "Each chat's catalogue row travels with the chat.",
  ),
  table("1p.db", "session_projects", { owner: "packer", packer: "chat" }, "Each chat's projects travel with the chat."),
  table(
    "1p.db",
    "session_operator_last",
    { owner: "instance" },
    "Per-operator last-written timestamp per chat, driving the sidebar's My chats view.",
  ),
  table("1p.db", "ui_preferences", { owner: "instance" }, "The operator's UI preferences."),
  table(
    "1p.db",
    "chat_folder_assignments",
    { owner: "rebuild" },
    "Chat-folder assignments, derived from the chatFolders preferences and rebuilt when the database opens.",
  ),
  table(
    "1p.db",
    "api_keys",
    { owner: "instance", secret: true, filter: API_KEYS_CARRIED },
    "API keys (their digests authorise callers); never the runtime's own service key. They arrive revoked, to be reissued.",
  ),
  table("1p.db", "api_key_usage", { owner: "instance", secret: true }, "API key usage, kept with its keys."),
  table("1p.db", "engram_coordinator_settings", { owner: "instance" }, "Memory coordinator settings."),
  table("1p.db", "engram_memory_settings", { owner: "instance" }, "Per-space memory settings."),
  table("1p.db", "engram_runs", { owner: "instance" }, "Memory run history."),
  table("1p.db", "engram_run_history_daily", { owner: "instance" }, "Memory run history, by day."),
  table("1p.db", "engram_queue", { owner: "leave" }, "Queued memory runs, in flight on the source."),
  table("1p.db", "entry_aliases", { owner: "instance" }, "Entry aliases."),
  table("1p.db", "project_browser_profiles", { owner: "instance" }, "Which browser profile each project uses."),
  table(
    "1p.db",
    "a2a_peers",
    { owner: "instance", filter: A2A_PEERS_CARRIED },
    "A2A pairings; domain-bound, restored only for the same domain; never this instance's own identity row.",
  ),
  table("1p.db", "a2a_grants", { owner: "instance" }, "A2A grants; domain-bound."),
  table("1p.db", "a2a_content_grants", { owner: "instance" }, "A2A content grants; domain-bound."),
  table("1p.db", "a2a_contexts", { owner: "instance" }, "A2A conversation contexts; domain-bound."),
  table("1p.db", "a2a_imported_agents", { owner: "instance" }, "Agents imported from peers; domain-bound."),
  table("1p.db", "a2a_published_agents", { owner: "instance" }, "Agents published to peers; domain-bound."),
  table("1p.db", "a2a_pairing_requests", { owner: "instance" }, "A2A pairing requests; domain-bound."),
  table("1p.db", "a2a_tasks", { owner: "instance" }, "A2A task history; domain-bound."),
  table("1p.db", "a2a_file_transfers", { owner: "leave" }, "A2A file transfers, in flight on the source."),
  // Sharing (private-repo/1p/plans/shared-documents/, schema 57): the share rows, their
  // rosters and documents are domain-bound like the A2A grants; the per-chat
  // wake counters are a budget, not the customer's data.
  table("1p.db", "shares", { owner: "instance" }, "Shares this instance owns or is a member of; domain-bound."),
  table("1p.db", "share_requests", { owner: "instance" }, "Join requests on shares this instance owns; domain-bound."),
  table("1p.db", "share_roster", { owner: "instance" }, "Signed share rosters; domain-bound."),
  table("1p.db", "share_documents", { owner: "instance" }, "The documents of each share and this instance's copies."),
  table(
    "1p.db",
    "share_sends",
    { owner: "instance" },
    "Sends made and received on shares: the history the chats show.",
  ),
  table(
    "1p.db",
    "share_chat_wake",
    { owner: "instance" },
    "Who may wake each share chat (Always) and what waits there.",
  ),
  table("1p.db", "share_chat_budget", { owner: "leave" }, "Per-chat remote wake counters, a running budget."),
  table("1p.db", "share_messages_kept", { owner: "leave" }, "Members' words on their way into a chat, in flight."),
  // The share kinds' own tables (schema 58, the fold of public links and chat
  // invites): domain-bound like the share rows they hang off.
  table("1p.db", "share_agent_links", { owner: "instance" }, "Public links' terms and counters; domain-bound."),
  table(
    "1p.db",
    "share_agent_conversations",
    { owner: "instance" },
    "Public-link conversations and their turn counts; domain-bound.",
  ),
  table("1p.db", "share_rooms", { owner: "instance" }, "Chat invites' rooms and use counts; domain-bound."),
  // Read-only copies of a chat: a public page of this instance, left behind
  // with its snapshot files (`state/sharing/readonly`); the target makes its own.
  table(
    "1p.db",
    "share_readonly_copies",
    { owner: "leave" },
    "Read-only copies of chats, readable by link; their snapshots stay behind too.",
  ),
  table("1p.db", "a2a_seen_nonces", { owner: "leave" }, "A2A replay nonces, in flight."),
  table("1p.db", "instance_transfer_sets", { owner: "leave" }, "Instance transfers, in flight."),
  table("1p.db", "instance_transfer_files", { owner: "leave" }, "Instance transfer files, in flight."),
  table("1p.db", "connection_oauth_intents", { owner: "leave" }, "OAuth connection attempts, in flight."),
  table("1p.db", "session_input_queue", { owner: "leave" }, "The session input queue, in flight."),
  table("1p.db", "session_input_receipts", { owner: "leave" }, "Session input receipts, in flight."),
  table("1p.db", "session_composer_queue_state", { owner: "leave" }, "Composer queue pause state, in flight."),
  table(
    "1p.db",
    "session_input_sender_watermarks",
    { owner: "leave" },
    "Per-sender send watermarks for in-flight session input queue lateness.",
  ),
  table(
    "1p.db",
    "skill_note_writers",
    { owner: "leave" },
    "Which chat wrote each shared skill's NOTES.md (T-1207, the fresh check). The rows name the source's sessions, and session keys are not unique across Arcs, so they never travel and no importer writes them.",
  ),
  table(
    "1p.db",
    "arc_divisions",
    { owner: "instance" },
    "Stored display names for arc divisions, keyed by arc root chat and division id (T-1210); travels with the instance.",
  ),
  table("1p.db", "chat_history_index", { owner: "rebuild" }, "The chat search index."),
  table("1p.db", "chat_history_offsets", { owner: "rebuild" }, "Chat history offsets."),
  table("1p.db", "compaction_reports", { owner: "rebuild" }, "Compaction reports."),
  table("1p.db", "session_locator_state", { owner: "rebuild" }, "Session locator state."),
  table("1p.db", "session_turn_state", { owner: "rebuild" }, "Turn state."),
  table("1p.db", "media_audio_transcript_checkpoints", { owner: "rebuild" }, "Audio transcription checkpoints."),
  // Cards in chats (private-repo/1p/plans/ui-cards/). Created by boot migrations, not by
  // player-one-db's own schema; the census test runs those migrations to see them.
  table(
    "1p.db",
    "ui_instances",
    { owner: "rebuild" },
    "Cards shown in chats: a cache and an answer lock, rebuilt from each chat's transcript when a card is read.",
  ),
  table(
    "1p.db",
    "ui_card_deliveries",
    { owner: "leave" },
    "Where cards were projected to channel chats, for settling those messages; a restored card answers in its web card.",
  ),
  table(
    "1p.db",
    "ui_card_edits",
    { owner: "leave" },
    "What the person typed into an open card and has not sent, for its agent to read; a restored card starts from the values it drew.",
  ),
  table(
    "1p.db",
    "ui_recipes",
    { owner: "instance" },
    "The card recipes agents saved for their projects (ui-cards DECISIONS 100); each row goes with its project.",
  ),
  table(
    "1p.db",
    "sandbox_suggestions",
    { owner: "instance" },
    "What sandboxed agents recorded for their owner to review: public visitors' words, untrusted, keyed by agent.",
  ),
  table(
    "1p.db",
    "sandbox_suggestion_displacements",
    { owner: "instance" },
    "How many unreviewed suggestions a full queue pushed out for each sandboxed agent; one counter row per agent.",
  ),
  table(
    "1p.db",
    "agent_profiles",
    { owner: "instance" },
    "Which profile each agent has and whether it was chosen or guessed; the target's boot refreshes the guessed rows.",
  ),
  table(
    "1p.db",
    "agent_harness",
    { owner: "instance" },
    "Which coding harness each harness agent runs on, with its machine, account, reach, read-only flag, models and MCP server names. A machine or server that did not travel names nothing on the target, and the agent's chats fail to start until it is set again.",
  ),
  table(
    "1p.db",
    "agent_mcp_servers",
    { owner: "instance" },
    "The MCP servers a harness agent added for itself, given to its sessions only. A Vault key one names travels as a reference; a key that did not travel leaves that server out of the agent's sessions on the target, with a notice.",
  ),
  // Teams before their members: the instance part dumps and restores tables
  // in this order, one transaction each, and a member row needs its team.
  table(
    "1p.db",
    "teams",
    { owner: "instance" },
    "The teams of agents, with their names and descriptions. Their project links do not travel: the target's boot links a team with no link there to the Default Project, and one whose id already has links there keeps them.",
  ),
  table(
    "1p.db",
    "team_members",
    { owner: "instance" },
    "Each team's members: an agent's role, title and notes in that team, and whom it reports to.",
  ),
  table(
    "1p.db",
    "seat_keys",
    { owner: "leave" },
    "The endpoint keys of the source's harness sessions, which end with the gateway that holds them, and the ended machine seat keys an older build made. Their api_keys rows stay behind with them.",
  ),
  table(
    "1p.db",
    "locks",
    { owner: "leave" },
    "Claims on shared resources and their queues, in flight: they name the source's sessions and time out on their own.",
  ),
  table(
    "1p.db",
    "machines",
    { owner: "instance", filter: MACHINES_CARRIED },
    "The servers work can run on, with their address, the vault reference of their key, what was found installed and their notes. The installation's own machine does not travel: its record describes the source host. A key reference whose vault item did not travel names nothing on the target, and the machine fails to connect until the key is added there.",
  ),
  table(
    "1p.db",
    "memory_accounts",
    { owner: "instance" },
    "The memory accounts the operator added: a Fold Community server or Fold, with its address, the vault reference of its key or token, and its place for Memory. A key reference whose vault item did not travel names nothing on the target, and the account fails to open until the key is added there.",
  ),
  table(
    "1p.db",
    "memory_spaces",
    { owner: "instance", filter: MEMORY_SPACES_CARRIED },
    "The one registry of memory spaces. A space connected from a memory account travels as its registry row, beside its account, and its places travel in the project graph by registry id (import-connected-memories.ts); its index record is the source's own, so it arrives as connect again and is connected again from its account on the target, which proves the space with the key. Each row is admitted by memory-space-registry/restore.ts before the boot step writes it. The instance's own spaces are not carried: their rows are rebuilt at boot from the spaces the backup brings, and their links travel by slug in the project graph.",
  ),
  table(
    "1p.db",
    "memory_copies",
    { owner: "leave" },
    "The latest copy of each Memory Space to a memory provider: where it stood and the space it was filling there. It belongs to the instance that ran it; the target starts its own copies, and a finished copy's space is already a connected memory, which travels.",
  ),
  table("1p.db", "trash_index", { owner: "leave" }, "The trash index, with the trash it indexes."),
  table("1p.db", "player_one_meta", { owner: "keepTarget" }, "Schema and migration markers of this instance."),

  // -------------------------------------------------------------------------
  // orchestration.db tables
  // -------------------------------------------------------------------------
  table("orchestration.db", "workspaces", { owner: "packer", packer: "workspace" }, "Workspaces."),
  table("orchestration.db", "jobs", { owner: "packer", packer: "job" }, "Jobs."),
  table("orchestration.db", "tasks", { owner: "packer", packer: "job" }, "A job's tasks."),
  table("orchestration.db", "runs", { owner: "packer", packer: "job" }, "A job's runs."),
  table("orchestration.db", "messages", { owner: "packer", packer: "job" }, "A job's messages."),
  table("orchestration.db", "activities", { owner: "packer", packer: "job" }, "A job's activity feed."),
  table("orchestration.db", "task_sessions", { owner: "instance" }, "Which chat each task ran in."),
  table("orchestration.db", "job_tombstones", { owner: "leave" }, "Markers of deleted jobs."),
  table("orchestration.db", "job_worker_runs", { owner: "leave" }, "Worker run ledger, in flight."),
  table("orchestration.db", "flow_builds", { owner: "packer", packer: "flow" }, "A flow's latest build."),
  table(
    "orchestration.db",
    "flow_trigger_state",
    { owner: "packer", packer: "flow" },
    "A flow's trigger state; arrives paused.",
  ),
  table("orchestration.db", "flow_providers", { owner: "packer", packer: "flowProvider" }, "Flow providers."),
  table("orchestration.db", "flow_provider_state", { owner: "leave" }, "A flow provider's live polling state."),
  table("orchestration.db", "flow_provider_runs", { owner: "leave" }, "Flow provider run history."),
  table("orchestration.db", "flow_provider_events", { owner: "leave" }, "Flow provider events."),
  table("orchestration.db", "flow_runs", { owner: "leave" }, "Flow run history and live runs."),
  table("orchestration.db", "flow_run_state", { owner: "leave" }, "Live flow run state."),
  table("orchestration.db", "flow_run_waits", { owner: "leave" }, "Flow runs waiting, in flight."),
  table("orchestration.db", "flow_events", { owner: "leave" }, "Flow run events."),
  table("orchestration.db", "flow_compile_dispatches", { owner: "leave" }, "Flow compiles in flight."),
  table("orchestration.db", "flow_conversation_locks", { owner: "leave" }, "Live flow conversation locks."),
  table("orchestration.db", "flow_dispatch_permits", { owner: "leave" }, "Live flow dispatch permits."),
  table("orchestration.db", "flow_readiness_reports", { owner: "rebuild" }, "Flow readiness, recomputed."),
  table("orchestration.db", "flow_semantic_lint_results", { owner: "rebuild" }, "Flow lint results, recomputed."),
  table("orchestration.db", "memory_systems", { owner: "packer", packer: "memorySystem" }, "Memory Spaces."),
  table("orchestration.db", "contact_lists", { owner: "packer", packer: "contactList" }, "Contact lists."),
  table(
    "orchestration.db",
    "contacts",
    { owner: "instance", filter: CONTACTS_IN_NO_LIST },
    "Contacts whose list is gone; the rest travel with their contact list.",
  ),
  table(
    "orchestration.db",
    "contact_channels",
    { owner: "instance", filter: `contactId IN (SELECT id FROM contacts WHERE ${CONTACTS_IN_NO_LIST})` },
    "Channels of contacts whose list is gone; the rest travel with their contact list.",
  ),
  table(
    "orchestration.db",
    "contact_handles",
    { owner: "instance" },
    "Every contact handle ever issued, so none is reused on the target.",
  ),
  table(
    "orchestration.db",
    "operator_channel_routing",
    { owner: "instance" },
    "Operator channel routing migrated once from operator.json.",
  ),
  table("orchestration.db", "contact_modes", { owner: "instance" }, "Per-contact notification routing modes."),
  table(
    "orchestration.db",
    "contact_active_modes",
    { owner: "instance" },
    "Active notification mode and optional expiry per contact.",
  ),
  table(
    "orchestration.db",
    "contact_trust",
    { owner: "leave" },
    "Which contacts the operator trusts to write to a chat of theirs: turned on again by the operator on each install.",
  ),
  table("orchestration.db", "agent_tags", { owner: "instance" }, "Agent tags."),
  table("orchestration.db", "tag_order", { owner: "instance" }, "Tag order."),
  table("orchestration.db", "applied_updates", { owner: "instance" }, "Which agent template updates were applied."),
  table("orchestration.db", "workspace_remotes", { owner: "instance" }, "Workspace sync remotes."),
  table("orchestration.db", "sync_baselines", { owner: "instance" }, "Workspace sync baselines."),
  table("orchestration.db", "sync_operations", { owner: "leave" }, "Workspace sync operation log."),
  table("orchestration.db", "workspace_mount_points", { owner: "instance" }, "Workspace mount points."),
  table("orchestration.db", "sandbox_workspace_shares", { owner: "instance" }, "Sandbox workspace shares."),
  table(
    "orchestration.db",
    "webhook_endpoints",
    { owner: "instance", secret: true },
    "Webhook endpoints: a path-mode endpoint's name is its whole credential, so the table is secret; endpoints arrive paused.",
  ),
  table(
    "orchestration.db",
    "webhook_registrations",
    { owner: "instance", secret: true },
    "Webhook registrations: a registration without a signing secret is authorised by its name alone, so the table is secret.",
  ),
  table(
    "orchestration.db",
    "subscription_registrations",
    { owner: "instance" },
    "Subscription registrations; secret columns redacted unless ticked.",
  ),
  // Unused since the OAuth relay went (2026-10-24), kept so a backup made before then still restores: each one
  // carries this table's row dump, and a restore refuses a table the census does not carry.
  table(
    "orchestration.db",
    "oauth_sessions",
    { owner: "instance", secret: true },
    "The retired OAuth relay's sessions.",
  ),
  table("orchestration.db", "backup_audit", { owner: "instance" }, "The backup audit log."),
  table("orchestration.db", "backup_exports", { owner: "leave" }, "The workbench's own export registry."),
  table("orchestration.db", "backup_export_parts", { owner: "leave" }, "The workbench's own export registry."),
  table("orchestration.db", "backup_export_notes", { owner: "leave" }, "The notes of the workbench's own exports."),
  table("orchestration.db", "backup_imports", { owner: "leave" }, "The workbench's own import registry."),
  table("orchestration.db", "backup_prepared_sets", { owner: "leave" }, "The workbench's own prepared-set registry."),
  table(
    "orchestration.db",
    "backup_moves",
    { owner: "leave" },
    "Move codes issued on the source: keys derived from move codes, in flight and instance-bound.",
  ),
  table(
    "orchestration.db",
    "backup_pulls",
    { owner: "leave" },
    "Pulls under way on the target: keys derived from move codes, in flight and instance-bound.",
  ),
  table("orchestration.db", "domain_events", { owner: "leave" }, "The domain-event outbox, in flight."),
  table("orchestration.db", "dynamic_tool_invocations", { owner: "leave" }, "Dynamic tool invocation log."),
  table(
    "orchestration.db",
    "operator_requests",
    { owner: "leave" },
    "Requests waiting for the operator, in flight on the source.",
  ),
  table("orchestration.db", "operator_request_deliveries", { owner: "leave" }, "Delivery state of operator requests."),
  table(
    "orchestration.db",
    "operator_request_tags",
    { owner: "leave" },
    "Indexed tag lookup table for operator requests.",
  ),
  table(
    "orchestration.db",
    "operator_request_cards",
    { owner: "leave" },
    "Indexed body-card lookup table for operator requests.",
  ),
  table("orchestration.db", "pending_asks", { owner: "leave" }, "Questions in flight."),
  table("orchestration.db", "session_nudge_state", { owner: "leave" }, "Live session nudge state."),
  table("orchestration.db", "meta", { owner: "keepTarget" }, "Schema markers of this instance."),

  // -------------------------------------------------------------------------
  // Top-level config keys
  // -------------------------------------------------------------------------
  configKey("gateway", "keepTarget", "Instance-bound: bind, auth, TLS, origins (`canon/instance-bound-config.ts`)."),
  configKey("meta", "keepTarget", "When and by which version this instance's config was written."),
  configKey("wizard", "keepTarget", "This instance's onboarding state."),
  configKey("discovery", "keepTarget", "This machine's network discovery."),
  configKey("canvasHost", "keepTarget", "This machine's canvas host binding."),
  configKey("nodeHost", "keepTarget", "This machine's node-host settings."),
  configKey("$schema", "leave", "An editor hint."),
  configKey("update", "instance", "The owner's Arc version and model list update preferences."),
  configKey("agents", "instance", "Agent defaults; `agents.list` is written by the agent packer and never merged."),
  configKey("auth", "instance", "Auth profile order and settings."),
  configKey("models", "instance", "Model providers and catalogue settings; secret values redacted unless ticked."),
  configKey("channels", "instance", "Channel accounts; secret values redacted unless ticked; accounts arrive paused."),
  configKey(
    "plugins",
    "instance",
    "Plugin entries; instance-bound paths (load paths, installs, allow-list) stay on the target.",
  ),
  configKey("tools", "instance", "Tool settings; instance-bound paths stay on the target."),
  configKey("browser", "instance", "Browser settings; instance-bound paths stay on the target."),
  configKey("hooks", "instance", "Hook settings; secret values redacted unless ticked."),
  configKey(
    "env",
    "instance",
    "Environment variables the instance loads, every value a secret: carried only with secrets, like state/.env. Without, the target keeps its own, never overwritten with redacted values.",
    { secret: true },
  ),
  configKey(
    "secrets",
    "instance",
    "Secret providers and references; carried only with secrets, because a provider can run a program on the target.",
    { secret: true },
  ),
  configKey(
    "signedRequests",
    "instance",
    "The destinations this instance signs HTTP requests to: each is standing approval to sign as the instance, so carried only with secrets (operator, 2026-11-03). The signing identity itself is the target's own and never moves.",
    { secret: true },
  ),
  configKey(
    "arc",
    "instance",
    "Live arc settings: which projects show a pretend arc; the ids are this instance's own.",
  ),
  configKey("workspaces", "instance", "Workspace settings, such as watch-ignore rules."),
  configKey("skills", "instance", "Skill settings."),
  configKey("memory", "instance", "Memory settings."),
  configKey("mcp", "instance", "MCP servers; secret values redacted unless ticked."),
  configKey("acp", "instance", "Agent client protocol settings."),
  configKey("session", "instance", "Session settings."),
  configKey("messages", "instance", "Message settings."),
  configKey("commands", "instance", "Command settings."),
  configKey("approvals", "instance", "Approval settings."),
  configKey("bindings", "instance", "Channel bindings."),
  configKey("broadcast", "instance", "Broadcast settings."),
  configKey("audio", "instance", "Audio settings."),
  configKey("media", "instance", "Media settings."),
  configKey("talk", "instance", "Talk settings."),
  configKey("cron", "instance", "Scheduler settings."),
  configKey("resources", "instance", "Resource monitor thresholds."),
  configKey("web", "instance", "Web settings."),
  configKey("ui", "instance", "UI settings."),
  configKey("logging", "instance", "Logging settings."),
  configKey("diagnostics", "instance", "Diagnostics settings."),
  configKey("cli", "instance", "CLI settings."),
];

/** Marker stored as the auto-created personal Notes workspace's description (`ui/src/lib/notes-api.ts`). */
export const PERSONAL_NOTES_WORKSPACE_DESCRIPTION = "__personal_notes__";

/**
 * What a new tenant boots with: the definition of fresh. A full restore goes
 * only into an instance whose candidate lists hold nothing beyond these (lane
 * 2's fresh check reads this list). The Default project is not an entity type;
 * the fresh check reads it through `DEFAULT_PROJECT_ID`.
 */
export const CENSUS_BOOT_DEFAULTS: readonly CensusBootDefault[] = [
  ...BUILTIN_PROFILES.map(
    (profile): CensusBootDefault => ({
      entityType: "agent",
      by: "id",
      id: profile.agentId,
      reason: "A built-in agent every instance boots with (`BUILTIN_PROFILES`).",
    }),
  ),
  ...BUILTIN_PROFILES.map(
    (profile): CensusBootDefault => ({
      entityType: "workspace",
      by: "ownerAgent",
      id: profile.agentId,
      reason: "A built-in agent's own workspace, registered at boot.",
    }),
  ),
  // Claude Code and Codex are seeded on every instance at boot (`ensureCoreAgents`), so a new tenant holds them and
  // their homes: without these a full restore into a fresh instance is refused, and an import makes a second beside them.
  ...SEEDED_HARNESS_AGENTS.map(
    (seed): CensusBootDefault => ({
      entityType: "agent",
      by: "id",
      id: seed.agentId,
      reason: "A harness agent every instance seeds at boot (`SEEDED_HARNESS_AGENTS`).",
    }),
  ),
  ...SEEDED_HARNESS_AGENTS.map(
    (seed): CensusBootDefault => ({
      entityType: "workspace",
      by: "ownerAgent",
      id: seed.agentId,
      reason: "A seeded harness agent's own home, registered at boot.",
    }),
  ),
  {
    entityType: "workspace",
    by: "slug",
    id: "default",
    reason: "The default workspace (`ensureDefaultWorkspace`).",
  },
  {
    entityType: "workspace",
    by: "slug",
    id: "memory-systems",
    reason: "The shared Memory Spaces workspace (`ensureMemorySystemsWorkspace`).",
  },
  {
    entityType: "workspace",
    by: "description",
    id: PERSONAL_NOTES_WORKSPACE_DESCRIPTION,
    reason: "The empty personal Notes workspace the Web UI creates on first connect (`ensureNotesWorkspace`).",
  },
  ...Object.values(CORE_PRIMARY_MEMORY_IDENTITIES).flatMap((identity): CensusBootDefault[] => [
    {
      entityType: "memorySystem",
      by: "slug",
      id: identity.slug,
      reason: `The core memory of ${identity.ownerAgent} (\`provisionCoreAgentMemory\`).`,
    },
    {
      entityType: "workspace",
      by: "slug",
      id: identity.slug,
      reason: `The workspace of ${identity.ownerAgent}'s core memory.`,
    },
  ]),
  {
    entityType: "contactList",
    by: "id",
    id: MAIN_CONTACT_LIST_ID,
    reason: "The Main contact list, which the orchestration schema seeds on every instance.",
  },
];

/** What a Workspace is matched by against the boot defaults, besides its id: its row's slug, owning agent, kind, marker description, manual flag, and emptiness on disk. */
export interface WorkspaceFacts {
  slug: string | null;
  agentId: string | null;
  kind: string | null;
  description?: string | null;
  isManual?: boolean;
  /** True only when the workspace's folder on disk holds no entries (checked by `fresh-check.ts` for `__personal_notes__`). */
  isEmpty?: boolean;
}

function bootDefaultMatches(pattern: string, value: string | null | undefined): boolean {
  if (!value) {
    return false;
  }
  if (!pattern.includes("*")) {
    return pattern === value;
  }
  const escaped = pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${escaped.join(".*")}$`).test(value);
}

/**
 * Which boot default an entity is, as a key naming the default and the value
 * it matched (`workspace:ownerAgent:general`), or null when it is none. Two
 * instances' entities with one key are the same boot default: the fresh check
 * reads this to call an instance fresh, and an import to map the source's
 * boot default onto the target's own rather than make a second one beside it.
 * `workspace` is the Workspace's row facts; only a Workspace needs them.
 */
export function bootDefaultKey(type: EntityType, id: string, workspace?: WorkspaceFacts | null): string | null {
  for (const entry of CENSUS_BOOT_DEFAULTS) {
    if (entry.entityType !== type) {
      continue;
    }
    let value: string | null | undefined;
    switch (entry.by) {
      case "id":
        value = id;
        break;
      case "slug":
        // A Memory Space's entity id is its slug; a Workspace's slug is on its row.
        value = type === "workspace" ? (workspace?.slug ?? null) : id;
        break;
      case "ownerAgent":
        value = type === "workspace" && workspace?.kind === "agent" ? workspace.agentId : null;
        break;
      case "description":
        // Auto-created personal Notes workspace: exact marker description, non-manual, unowned standalone workspace.
        // Never matched by name or slug; `fresh-check.ts` also requires `isEmpty === true` so user notes never pass.
        value =
          type === "workspace" &&
          workspace != null &&
          workspace.agentId == null &&
          (workspace.kind == null || workspace.kind === "workspace") &&
          workspace.isManual !== true
            ? (workspace.description ?? null)
            : null;
        break;
    }
    if (bootDefaultMatches(entry.id, value)) {
      return `${type}:${entry.by}:${value}`;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Lookups
// ---------------------------------------------------------------------------

/** The census indexed by key. */
export const CENSUS_BY_KEY: ReadonlyMap<string, CensusEntry> = new Map(
  CENSUS.map((entry) => [censusKey(entry.store), entry]),
);

function segmentPattern(segment: string): RegExp {
  const escaped = segment.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*");
  return new RegExp(`^${escaped}$`);
}

const COMPILED_PATHS = CENSUS.flatMap((entry) =>
  entry.store.kind === "path"
    ? [
        {
          entry,
          root: entry.store.root,
          segments: entry.store.path.split("/").map(segmentPattern),
          literal: !entry.store.path.includes("*"),
        },
      ]
    : [],
);

/** A root-relative path, seen from every root that is the same directory on this host. */
export interface CensusPathCandidate {
  root: InstanceRoot;
  path: string;
}

/**
 * The entry that owns a path: the most specific entry whose pattern matches
 * the path or one of its ancestors, across every root the path is under. More
 * segments win; at equal depth a literal beats a pattern. Null when no entry
 * covers it (an unclassified store).
 */
export function resolveCensusPathOwner(candidates: readonly CensusPathCandidate[]): CensusEntry | null {
  let best: { entry: CensusEntry; depth: number; literal: boolean } | null = null;
  for (const candidate of candidates) {
    const segments = candidate.path.split("/").filter(Boolean);
    for (const compiled of COMPILED_PATHS) {
      if (compiled.root !== candidate.root || compiled.segments.length > segments.length) {
        continue;
      }
      if (!compiled.segments.every((pattern, index) => pattern.test(segments[index]))) {
        continue;
      }
      const depth = compiled.segments.length;
      if (!best || depth > best.depth || (depth === best.depth && compiled.literal && !best.literal)) {
        best = { entry: compiled.entry, depth, literal: compiled.literal };
      }
    }
  }
  return best?.entry ?? null;
}

/**
 * True when a census entry names something strictly below this path under one
 * of its roots, so a walk must look inside rather than hand the whole folder to
 * the folder's own owner (`cron/` is left, `cron/runs/` is carried).
 */
export function censusHasEntriesBelow(candidates: readonly CensusPathCandidate[]): boolean {
  return candidates.some((candidate) => {
    const segments = candidate.path.split("/").filter(Boolean);
    return COMPILED_PATHS.some(
      (compiled) =>
        compiled.root === candidate.root &&
        compiled.segments.length > segments.length &&
        segments.every((segment, index) => compiled.segments[index].test(segment)),
    );
  });
}

/**
 * True when an archive path is a file the `instance` packer carried from a
 * store of the customer's own content (`customerContent`), so a credential's
 * shape in it is a warning rather than a failure. Anything else under
 * `instance/` is a system store, and so is anything this cannot read exactly
 * as the packer writes it (`instance/files/<root>/<path>`, a safe path, a root
 * the census knows, never under `instance/secrets/`): it fails closed.
 */
export function isCustomerContentArchivePath(archivePath: string): boolean {
  const prefix = `${INSTANCE_ARCHIVE_PATHS.files}/`;
  if (!archivePath.startsWith(prefix)) {
    return false;
  }
  const rest = archivePath.slice(prefix.length);
  const cut = rest.indexOf("/");
  if (cut <= 0) {
    return false;
  }
  const root = rest.slice(0, cut);
  const path = rest.slice(cut + 1);
  if (!INSTANCE_ROOTS.has(root) || !isSafeRelativePath(path)) {
    return false;
  }
  const entry = resolveCensusPathOwner([{ root: root as InstanceRoot, path }]);
  return entry?.owner === "instance" && entry.customerContent === true;
}

/** The census entry of one table, if any. */
export function censusTableEntry(database: string, name: string): CensusEntry | undefined {
  return CENSUS_BY_KEY.get(censusKey({ kind: "table", database, table: name }));
}

/** The census entry of one top-level config key, if any. */
export function censusConfigEntry(key: string): CensusEntry | undefined {
  return CENSUS_BY_KEY.get(censusKey({ kind: "configKey", key }));
}
