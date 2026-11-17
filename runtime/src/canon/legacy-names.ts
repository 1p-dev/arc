/**
 * Canon fact: the spellings data written before the rename to Player One
 * carries, and the spelling this build reads each of them as.
 *
 * Operator ruling 45 (private-repo/1p/plans/rename-player-one/PLAN.md): keep old
 * spellings, but from now on write new ones. Stored data is not converted in
 * bulk. A reader of data an older build wrote, or of a value another system
 * sends back, accepts the old spelling in one of two ways: a field reader
 * falls back to the old key or value named here (`row.new ?? row[LEGACY_...]`),
 * and an entry point (config validation, the auth-profile store, a client id)
 * passes the whole value through one of the normalizers here. Either way, only
 * the new spelling is held in memory, and every WRITE uses it, so a config or
 * auth-profile store comes back in the new spelling on its next save. The one
 * in-place conversion is the database's, renamed once at first open
 * (`player-one-db/schema.ts`).
 *
 * The rules, for every function in this module:
 *   - pure: no I/O, no clock, no logging;
 *   - idempotent: new-spelling input comes back unchanged, and normalizing
 *     twice equals normalizing once;
 *   - copy on write: an input with nothing to rename is returned as the same
 *     object, and a changed one is a shallow copy, never a mutation;
 *   - exact: a value is renamed only when it IS an old spelling (an exact
 *     value, an exact key, or an exact prefix of a known shape), never because
 *     it merely contains the letters. Message text is never edited here; the
 *     one string read inside is a shell command, and only for the Vault
 *     launcher where it stands as the command word (V3).
 *
 * Inventory and recognition rules: scripts/rename-player-one/host/RULES.md,
 * sections 1 and 2 (the rule ids are cited beside each block). Names that
 * cannot be read both ways (the vault label, the A2A signing purposes, the
 * voice-bot labels, the OAuth refresh salt) are declared here too, in the
 * "Held stored formats" section at the end: they keep their old spelling for
 * everyone, new installs included, their owners export them under the names
 * they always had, and `held-stored-formats.test.ts` pins every byte.
 *
 * A LEAF ON PURPOSE: this module imports nothing. Canon owners import their
 * old spellings from here (`internal-context-marker.ts`, `wire-headers.ts`),
 * so an import in the other direction would be a cycle. The new spelling on
 * the right of each map is therefore written out, and
 * `legacy-names.test.ts` pins every one of them to the module that owns it.
 * Extensions cannot import `src/`; a channel reader keeps a local copy of its
 * map, pinned against this module by a parity test, as the canon README says.
 */

type PlainRecord = Record<string, unknown>;

/** The product token every old spelling maps to, in its kebab form. */
const PLAYER_ONE = "player-one";

function isRecord(value: unknown): value is PlainRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

/** Assign an own data property, so a stored `__proto__` key stays a key. */
function setOwn(record: PlainRecord, key: string, value: unknown): void {
  Object.defineProperty(record, key, { value, enumerable: true, writable: true, configurable: true });
}

function lookup(map: Readonly<Record<string, string>>, key: string): string | undefined {
  return hasOwn(map, key) ? map[key] : undefined;
}

/**
 * `record` with each key in `map` renamed, in its place. When the new key is
 * already present it wins and the old one is dropped. The same object comes
 * back when no key needed renaming.
 */
function renameKeys<T extends PlainRecord>(record: T, map: Readonly<Record<string, string>>): T {
  if (!Object.keys(record).some((key) => hasOwn(map, key))) {
    return record;
  }
  const out: PlainRecord = {};
  for (const [key, value] of Object.entries(record)) {
    const next = lookup(map, key) ?? key;
    if (next !== key && hasOwn(record, next)) {
      continue;
    }
    setOwn(out, next, value);
  }
  return out as T;
}

/** `value` with an old prefix swapped for its new one, or `value` itself. */
function swapPrefix(value: string, prefixes: Readonly<Record<string, string>>): string {
  for (const [from, to] of Object.entries(prefixes)) {
    if (value.startsWith(from)) {
      return `${to}${value.slice(from.length)}`;
    }
  }
  return value;
}

/** Map each element, drop the duplicates the mapping creates, keep the order. Same array when unchanged. */
function mapUnique(values: readonly string[], map: (value: string) => string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  let changed = false;
  for (const value of values) {
    const next = map(value);
    if (seen.has(next)) {
      changed = true;
      continue;
    }
    seen.add(next);
    out.push(next);
    changed ||= next !== value;
  }
  return changed ? out : (values as string[]);
}

/** Set `key` on a copy of `record` when `next` differs from what it holds. */
function withField<T extends PlainRecord>(record: T, key: string, next: unknown): T {
  if (record[key] === next) {
    return record;
  }
  const out = { ...record } as PlainRecord;
  setOwn(out, key, next);
  return out as T;
}

/** Apply `normalize` to `record[key]` when it is a string. */
function mapStringField<T extends PlainRecord>(record: T, key: string, normalize: (value: string) => string): T {
  const value = record[key];
  return typeof value === "string" ? withField(record, key, normalize(value)) : record;
}

// ---------------------------------------------------------------------------
// D2. Vault and connection references.

/** The `provider` an older build stamped on a native vault or connection ref. */
export const LEGACY_REF_PROVIDERS: readonly string[] = ["easy", "openclaw"];

/** Connection adapters renamed with the product. */
export const LEGACY_CONNECTION_ADAPTERS: Readonly<Record<string, string>> = {
  "easy-test-service": "player-one-test-service",
};

const VAULT_REF_KEYS = new Set(["source", "provider", "id"]);
const CONNECTION_REF_KEYS = new Set(["source", "provider", "adapter", "id"]);

function hasOnlyKeys(record: PlainRecord, allowed: ReadonlySet<string>): boolean {
  return Object.keys(record).every((key) => allowed.has(key));
}

/**
 * A native vault ref (`{ source: "vault", provider, id }`) or connection ref
 * (`{ source: "connection", provider, adapter?, id }`) with an old provider,
 * as the ref this build writes. Anything else comes back as it is: an `env`,
 * `file` or `exec` ref's provider is an operator's alias, and an object with
 * any extra key is not a ref.
 */
export function normalizeLegacySecretRef<T>(value: T): T {
  if (!isRecord(value) || typeof value.provider !== "string" || !LEGACY_REF_PROVIDERS.includes(value.provider)) {
    return value;
  }
  if (typeof value.id !== "string" || value.id.trim() === "") {
    return value;
  }
  if (value.source === "vault" && hasOnlyKeys(value, VAULT_REF_KEYS)) {
    return { ...value, provider: PLAYER_ONE } as T;
  }
  if (value.source === "connection" && hasOnlyKeys(value, CONNECTION_REF_KEYS)) {
    const adapter = typeof value.adapter === "string" ? lookup(LEGACY_CONNECTION_ADAPTERS, value.adapter) : undefined;
    return { ...value, provider: PLAYER_ONE, ...(adapter ? { adapter } : {}) } as T;
  }
  return value;
}

const MAX_WALK_DEPTH = 64;

/**
 * `value` with every native vault and connection ref inside it normalized,
 * at any depth, for a structure read whole: a config file, a session entry,
 * an auth-profile store, a stored JSON column. Copy on write along the path
 * to each change; untouched branches are shared.
 */
export function normalizeLegacyRefsDeep<T>(value: T): T {
  return walkRefs(value, 0) as T;
}

function walkRefs(value: unknown, depth: number): unknown {
  if (depth > MAX_WALK_DEPTH || value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    let out: unknown[] | undefined;
    value.forEach((item, index) => {
      const next = walkRefs(item, depth + 1);
      if (next !== item) {
        out ??= [...value];
        out[index] = next;
      }
    });
    return out ?? value;
  }
  const ref = normalizeLegacySecretRef(value);
  if (ref !== value) {
    return ref;
  }
  let out: PlainRecord | undefined;
  for (const [key, item] of Object.entries(value as PlainRecord)) {
    const next = walkRefs(item, depth + 1);
    if (next !== item) {
      out ??= { ...(value as PlainRecord) };
      setOwn(out, key, next);
    }
  }
  return out ?? value;
}

// ---------------------------------------------------------------------------
// D3. Provider ids, model refs, auth profile ids.

/** Provider ids an older build wrote, by the id this build reads them as. */
export const LEGACY_PROVIDER_IDS: Readonly<Record<string, string>> = {
  "easy-voice": "player-one-voice",
  "easy-dev-fake": "player-one-dev-fake",
  "easy-test-harness": "player-one-test-harness",
  "easy-proxy": "player-one-proxy",
};

/** Model ids that carried the product name. */
export const LEGACY_MODEL_IDS: Readonly<Record<string, string>> = {
  "easy-proxy-model": "player-one-proxy-model",
};

/**
 * The provider an older build stamped on an assistant transcript row that is
 * not model output (a delivery mirror, a gateway-injected notice), and on a
 * session entry whose model is one of `LEGACY_TRANSCRIPT_ONLY_MODELS` (S3).
 * On a transcript row (T5) it is read where a chat's usage and model are
 * taken from its rows (`gateway/session-utils.fs.ts`); the readers of a live
 * run's rows see only rows this build wrote. `openclaw` is never a provider id
 * anywhere else.
 */
export const LEGACY_TRANSCRIPT_ONLY_PROVIDER = "openclaw";

/** The models a transcript-only provider pairs with on a session entry. */
export const LEGACY_TRANSCRIPT_ONLY_MODELS: readonly string[] = ["delivery-mirror", "gateway-injected"];

/** A provider id, as this build reads it. */
export function normalizeLegacyProviderId(id: string): string {
  return lookup(LEGACY_PROVIDER_IDS, id) ?? id;
}

/**
 * A model ref, `provider/model` or a bare model id, as this build reads it:
 * the provider before the first `/`, and a model id that carried the name.
 */
export function normalizeLegacyModelRef(ref: string): string {
  const slash = ref.indexOf("/");
  if (slash < 0) {
    return lookup(LEGACY_MODEL_IDS, ref) ?? ref;
  }
  const provider = ref.slice(0, slash);
  const model = ref.slice(slash + 1);
  const nextProvider = normalizeLegacyProviderId(provider);
  const nextModel = lookup(LEGACY_MODEL_IDS, model) ?? model;
  return nextProvider === provider && nextModel === model ? ref : `${nextProvider}/${nextModel}`;
}

/**
 * An auth profile id, `<provider>:<name>`, by its provider part. The name
 * part is the operator's or a stored id and is never touched:
 * `groq:easy-infrastructure` stays as it is, because the boot clean-up finds
 * that row by its stored id (`LEGACY_MANAGED_GROQ_PROFILE_ID`).
 */
export function normalizeLegacyAuthProfileId(id: string): string {
  const colon = id.indexOf(":");
  if (colon < 0) {
    return normalizeLegacyProviderId(id);
  }
  const provider = id.slice(0, colon);
  const next = normalizeLegacyProviderId(provider);
  return next === provider ? id : `${next}${id.slice(colon)}`;
}

/**
 * The vault integration principal a provider's grants name, `provider:<id>`
 * (V1): `provider:easy-voice` on a grant row reads as `provider:player-one-voice`.
 */
export function normalizeLegacyVaultPrincipalId(principalId: string): string {
  const prefix = "provider:";
  if (!principalId.startsWith(prefix)) {
    return principalId;
  }
  const provider = principalId.slice(prefix.length);
  const next = normalizeLegacyProviderId(provider);
  return next === provider ? principalId : `${prefix}${next}`;
}

// ---------------------------------------------------------------------------
// D4. Shipped skill ids.

/** Shipped skills renamed with the product, by the id each ships under now. */
export const LEGACY_SKILL_IDS: Readonly<Record<string, string>> = {
  "easy-system": "player-one-system",
  "easy-agents": "player-one-agents",
  "easy-architecture": "player-one-architecture",
  "easy-context-search": "player-one-context-search",
  "easy-deploy": "player-one-deploy",
  "easy-flows": "player-one-flows",
  "easy-gateway": "player-one-gateway",
  "easy-gateway-usage": "player-one-gateway-usage",
  "easy-memory-search": "player-one-memory-search",
  "easy-models-auth": "player-one-models-auth",
  "easy-orchestration": "player-one-orchestration",
  "easy-skills-prompts": "player-one-skills-prompts",
  "easy-ui": "player-one-ui",
  "easy-voice": "player-one-voice",
  "easy-workspaces": "player-one-workspaces",
  "easy-rider-setup": "sidekick-setup",
  "easy-rider-troubleshoot": "sidekick-troubleshoot",
  "easy-rider-use": "sidekick-use",
  "ui-rider-app": "ui-sidekick-app",
  "ui-rider-browser-panel": "ui-sidekick-browser-panel",
  "ui-rider-panel": "ui-sidekick-panel",
  "rider-router": "sidekick-router",
};

/** A skill id, as this build reads it. */
export function normalizeLegacySkillId(id: string): string {
  return lookup(LEGACY_SKILL_IDS, id) ?? id;
}

/** A list of skill ids (an agent's `skills`, `loadedSkills`, `forceLoaded`), duplicates dropped. */
export function normalizeLegacySkillIds(ids: readonly string[]): string[] {
  return mapUnique(ids, normalizeLegacySkillId);
}

// ---------------------------------------------------------------------------
// D6. Plugin ids.

/** Bundled plugins renamed with the product. */
export const LEGACY_PLUGIN_IDS: Readonly<Record<string, string>> = {
  "easy-models": "player-one-models",
};

/** A plugin id (a `plugins.entries` key, an allow or deny entry, a manifest `id`). */
export function normalizeLegacyPluginId(id: string): string {
  return lookup(LEGACY_PLUGIN_IDS, id) ?? id;
}

/**
 * The session key prefixes a conversation binding to the Codex app-server
 * plugin was stored under before plugin-owned bindings existed. Matched as
 * they were written, never renamed: `plugins/conversation-binding.ts` treats
 * such a binding as legacy and moves it into the approval flow.
 */
export const LEGACY_CODEX_PLUGIN_SESSION_PREFIXES: readonly string[] = [
  "openclaw-app-server:thread:",
  "openclaw-codex-app-server:thread:",
];

// ---------------------------------------------------------------------------
// D7. Sidekick (formerly Easy Rider) and gateway client values.

/** Chat surfaces a Sidekick reports, and that session entries and system entries store. */
export const LEGACY_SIDEKICK_SURFACES: Readonly<Record<string, string>> = {
  "rider-desktop": "sidekick-desktop",
  "rider-browser": "sidekick-browser",
};

/** Typed system entry types. */
export const LEGACY_SYSTEM_ENTRY_TYPES: Readonly<Record<string, string>> = {
  "rider-mode-changed": "sidekick-mode-changed",
};

/**
 * Prefixes of the keys Sidekick lines and identities are stored under: the
 * system entry rollup key, the idempotency keys of the connection lines, and
 * the vault runtime identity of a Sidekick node.
 */
export const LEGACY_SIDEKICK_KEY_PREFIXES: Readonly<Record<string, string>> = {
  "rider-mode:": "sidekick-mode:",
  "rider-line:": "sidekick-line:",
  "rider-conn:": "sidekick-conn:",
  "rider-node:": "sidekick-node:",
};

/**
 * The capability namespace a Sidekick node declares (`rider.mode:`,
 * `rider.tool:`, `rider.shell:`, `rider.files:`, `rider.files.all:`,
 * `rider.surface:`), on the wire from an older app and in `nodes/paired.json`.
 */
export const LEGACY_NODE_CAP_PREFIXES: Readonly<Record<string, string>> = {
  "rider.": "sidekick.",
};

/** Node events an older Sidekick sends. */
export const LEGACY_NODE_EVENTS: Readonly<Record<string, string>> = {
  "rider.mode.changed": "sidekick.mode.changed",
  "rider.cdp.event": "sidekick.cdp.event",
};

/** Gateway client ids an older client connects with, and `devices/paired.json` stores. */
export const LEGACY_GATEWAY_CLIENT_IDS: Readonly<Record<string, string>> = {
  "openclaw-control-ui": "player-one-control-ui",
  "easy-control-ui": "player-one-control-ui",
  "openclaw-macos": "player-one-macos",
  "openclaw-ios": "player-one-ios",
  "openclaw-android": "player-one-android",
  "openclaw-probe": "player-one-probe",
};

/** A chat surface (`origin.surface`, a system entry's `data.surface`). */
export function normalizeLegacySidekickSurface(surface: string): string {
  return lookup(LEGACY_SIDEKICK_SURFACES, surface) ?? surface;
}

/** A typed system entry's `type`. */
export function normalizeLegacySystemEntryType(type: string): string {
  return lookup(LEGACY_SYSTEM_ENTRY_TYPES, type) ?? type;
}

/** A rollup key, idempotency key or runtime identity under a Sidekick prefix. */
export function normalizeLegacySidekickKey(key: string): string {
  return swapPrefix(key, LEGACY_SIDEKICK_KEY_PREFIXES);
}

/** One node capability. */
export function normalizeLegacyNodeCap(cap: string): string {
  return swapPrefix(cap, LEGACY_NODE_CAP_PREFIXES);
}

/** A node's capability list, duplicates dropped. */
export function normalizeLegacyNodeCaps(caps: readonly string[]): string[] {
  return mapUnique(caps, normalizeLegacyNodeCap);
}

/** A node event name. */
export function normalizeLegacyNodeEvent(event: string): string {
  return lookup(LEGACY_NODE_EVENTS, event) ?? event;
}

/** A gateway client id. */
export function normalizeLegacyGatewayClientId(id: string): string {
  return lookup(LEGACY_GATEWAY_CLIENT_IDS, id) ?? id;
}

/**
 * The side panel's route as an Easy Rider build loads it: `/rider`,
 * `/rider/<agentId>/<sessionId>`, and the viewer at `/rider/view`. Served as
 * an alias of `/sidekick`. While an Easy Rider build hosts the panel the page
 * stays on this base, because that build keeps its panel on this path and
 * hands any other one to the default browser.
 */
export const LEGACY_SIDEKICK_ROUTE = "/rider";

/**
 * The type prefix of the messages an Easy Rider extension and its framed panel
 * exchange (`easy-rider:sign-in`). The panel reads either family, and answers
 * an Easy Rider host in this one, the only one that host understands.
 */
export const LEGACY_SIDEKICK_FRAME_MESSAGE_PREFIXES: Readonly<Record<string, string>> = {
  "easy-rider:": "sidekick:",
};

/** The prefix of the refusal codes an Easy Rider build answers with (`RIDER_MODE_REFUSED`). */
export const LEGACY_SIDEKICK_ERROR_CODE_PREFIXES: Readonly<Record<string, string>> = {
  RIDER_: "SIDEKICK_",
};

/**
 * The desktop driver helper an Easy Rider build installs beside the app. Its
 * refusal names it when the helper is missing: `no easy-rider-driver beside
 * <path>` (`easy-rider-driver.exe` on Windows).
 */
export const LEGACY_SIDEKICK_DRIVER_NAME = "easy-rider-driver";

/** A frame message type (`easy-rider:sign-in`). */
export function normalizeLegacySidekickFrameMessageType(type: string): string {
  return swapPrefix(type, LEGACY_SIDEKICK_FRAME_MESSAGE_PREFIXES);
}

/** A refusal code a Sidekick node answers with (`RIDER_MODE_REFUSED`). */
export function normalizeLegacySidekickErrorCode(code: string): string {
  return swapPrefix(code, LEGACY_SIDEKICK_ERROR_CODE_PREFIXES);
}

// ---------------------------------------------------------------------------
// D8, C3 to C6. Browser profiles and drivers.

/**
 * The default browser profile's old names, in the old resolver's precedence:
 * `easy` wins over `openclaw` (`e8024bfa6f` `browser/config.ts`
 * `ensureDefaultProfile`).
 */
export const LEGACY_BROWSER_PROFILE_NAMES: readonly string[] = ["easy", "openclaw"];

/** The managed (CDP) driver's old values. */
export const LEGACY_BROWSER_DRIVERS: readonly string[] = ["openclaw", "clawd"];

/**
 * A browser profile name (`browser.defaultProfile`, an allowlist entry, a
 * project's profile row). Matched on the trimmed lower-case form, as the
 * project profile table compares names.
 */
export function normalizeLegacyBrowserProfileName(name: string): string {
  return LEGACY_BROWSER_PROFILE_NAMES.includes(name.trim().toLowerCase()) ? PLAYER_ONE : name;
}

/** A profile's `driver`. */
export function normalizeLegacyBrowserDriver(driver: string): string {
  return LEGACY_BROWSER_DRIVERS.includes(driver) ? PLAYER_ONE : driver;
}

/**
 * `browser.profiles` with the default profile under its new key (C4). A
 * `player-one` profile already present wins and the old ones are dropped;
 * otherwise `easy` is taken, then `openclaw`, as the old resolver did. Each
 * kept profile's `driver` is normalized too.
 */
export function normalizeLegacyBrowserProfiles<T>(profiles: Readonly<Record<string, T>>): Record<string, T> {
  const source = profiles as Record<string, T>;
  const keys = Object.keys(source);
  const legacyKeys = keys.filter((key) => LEGACY_BROWSER_PROFILE_NAMES.includes(key));
  let out: Record<string, T> = source;
  if (legacyKeys.length > 0) {
    const keep = hasOwn(source, PLAYER_ONE)
      ? undefined
      : LEGACY_BROWSER_PROFILE_NAMES.find((name) => hasOwn(source, name));
    out = {};
    for (const key of keys) {
      if (!LEGACY_BROWSER_PROFILE_NAMES.includes(key)) {
        setOwn(out as PlainRecord, key, source[key]);
      } else if (key === keep) {
        setOwn(out as PlainRecord, PLAYER_ONE, source[key]);
      }
    }
  }
  let copied = out !== source;
  for (const [key, profile] of Object.entries(out)) {
    if (!isRecord(profile) || typeof profile.driver !== "string") {
      continue;
    }
    const driver = normalizeLegacyBrowserDriver(profile.driver);
    if (driver !== profile.driver) {
      if (!copied) {
        out = { ...out };
        copied = true;
      }
      setOwn(out as PlainRecord, key, { ...profile, driver } as T);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// C7. Tool groups.

/**
 * Tool group names renamed with the product: an `allow`, `deny` or
 * `alsoAllow` entry in the config, an agent file or a per-agent tool override.
 */
export const LEGACY_TOOL_GROUPS: Readonly<Record<string, string>> = {
  "group:openclaw": "group:player-one",
};

/** One `allow`, `deny` or `alsoAllow` entry, as the group expansion reads it. */
export function normalizeLegacyToolGroup(entry: string): string {
  return lookup(LEGACY_TOOL_GROUPS, entry) ?? entry;
}

// ---------------------------------------------------------------------------
// T1, S1. The session version key (and the `chat_history_index` column named after it, DB3).

/**
 * The session version key an older build wrote on a transcript header and a
 * session entry. No reader takes it there: an entry without the new key is a
 * legacy chat and is stamped on its first read
 * (`sessions/legacy-session-version.ts`). `player-one-db/schema.ts` renames the
 * history index column of the same name once.
 */
export const LEGACY_SESSION_VERSION_KEY = "easySessionVersion";

const SESSION_VERSION_KEYS: Readonly<Record<string, string>> = {
  [LEGACY_SESSION_VERSION_KEY]: "playerOneSessionVersion",
};

// ---------------------------------------------------------------------------
// T3, T7. Transcript rows an older build wrote.
//
// This build writes the new spellings. The readers an old chat depends on (the
// model's context, the chat history, the turn index, memory and compaction)
// read these beside them; a tail-only, cache or diagnostic reader does not,
// because an old row there stops mattering after the chat's next turn.

/** Keys an older build wrote on a transcript `message` (`turn` also on the entry and its `details`). */
export const LEGACY_TRANSCRIPT_KEYS = {
  /** A typed system entry's metadata, read beside `playerOneSystem`. */
  system: "openclawSystem",
  /** The durable turn number, read beside `playerOneTurn`. */
  turn: "openclawTurn",
  /** An assistant row's display policy, read beside `playerOneDisplay`. */
  display: "openclawDisplay",
  /** The mark on a persisted abort partial, read beside `playerOneAbort`. */
  abort: "openclawAbort",
  /** A person's row appended without a run, read beside `playerOneAppendedWithoutRun`. */
  appendedWithoutRun: "openclawAppendedWithoutRun",
} as const;

/** `customType` values an older build wrote, each read beside the constant it names. */
export const LEGACY_CUSTOM_TYPES = {
  /** `MID_TURN_MESSAGE_CUSTOM_TYPE`: a message sent while a turn ran. */
  midTurnMessage: "openclaw.mid_turn_message",
  /** The interrupt a `sessions_yield` leaves at a chat's end (`pi-embedded-runner/run/attempt.ts`). */
  sessionsYieldInterrupt: "openclaw.sessions_yield_interrupt",
} as const;

// ---------------------------------------------------------------------------
// T8. The internal-context marker.

/**
 * The marker's spellings before it named no product. Read wherever the marker
 * is recognized (`internal-context-marker.ts` and the UI's copy); only in
 * user-role and custom-role text, never in assistant text.
 */
export const LEGACY_INTERNAL_CONTEXT_MARKERS: readonly string[] = [
  "Easy runtime context (internal):",
  "OpenClaw runtime context (internal):",
];

// ---------------------------------------------------------------------------
// S1 to S7. Session entries.

const SESSION_PROVIDER_FIELDS = ["modelProvider", "providerOverride", "usageModelProvider"] as const;
const SESSION_MODEL_REF_FIELDS = [
  "model",
  "modelOverride",
  "fallbackNoticeSelectedModel",
  "fallbackNoticeActiveModel",
] as const;

function skillsSnapshotNamesLegacySkill(snapshot: unknown): boolean {
  if (snapshot === undefined) {
    return false;
  }
  let text: string;
  try {
    text = JSON.stringify(snapshot) ?? "";
  } catch {
    return false;
  }
  return Object.keys(LEGACY_SKILL_IDS).some((id) => text.includes(`"${id}"`));
}

/**
 * A session entry (a `sessions.json` value or a `sessions.db` row's
 * `data_json`), as this build reads it: the version key (S1), provider and
 * model fields (S3), `loadedSkills` (S4), `origin.surface` (S6) and every
 * native ref in it (S7). A `skillsSnapshot` that names an old skill id is
 * dropped (S5): it is a cache, rebuilt on the next turn, and keeping it would
 * offer the model skills under names nothing ships.
 */
export function normalizeLegacySessionEntry<T>(entry: T): T {
  if (!isRecord(entry)) {
    return entry;
  }
  let out: PlainRecord = renameKeys(entry, SESSION_VERSION_KEYS);
  const model = typeof out.model === "string" ? out.model : undefined;
  for (const field of SESSION_PROVIDER_FIELDS) {
    out = mapStringField(out, field, (provider) =>
      provider === LEGACY_TRANSCRIPT_ONLY_PROVIDER &&
      model !== undefined &&
      LEGACY_TRANSCRIPT_ONLY_MODELS.includes(model)
        ? PLAYER_ONE
        : normalizeLegacyProviderId(provider),
    );
  }
  for (const field of SESSION_MODEL_REF_FIELDS) {
    out = mapStringField(out, field, normalizeLegacyModelRef);
  }
  out = mapStringField(out, "authProfileOverride", normalizeLegacyAuthProfileId);
  if (Array.isArray(out.loadedSkills) && out.loadedSkills.every((id) => typeof id === "string")) {
    out = withField(out, "loadedSkills", normalizeLegacySkillIds(out.loadedSkills));
  }
  if (skillsSnapshotNamesLegacySkill(out.skillsSnapshot)) {
    out = { ...out };
    delete out.skillsSnapshot;
  }
  if (isRecord(out.origin)) {
    out = withField(out, "origin", mapStringField(out.origin, "surface", normalizeLegacySidekickSurface));
  }
  return normalizeLegacyRefsDeep(out) as T;
}

// ---------------------------------------------------------------------------
// A1 to A3. Auth profiles.

/** The vault cut-over marker an older build stamped on a migrated profile (A2). */
export const LEGACY_VAULT_CUTOVER_MARKERS: Readonly<Record<string, string>> = {
  "easy-vault-v1": "player-one-vault-v1",
};

/** A profile's `metadata.vaultCutover`. */
export function normalizeLegacyVaultCutoverMarker(marker: string): string {
  return lookup(LEGACY_VAULT_CUTOVER_MARKERS, marker) ?? marker;
}

function renameRecordKeys<T>(
  record: Readonly<Record<string, T>>,
  normalize: (key: string) => string,
): Record<string, T> {
  const source = record as Record<string, T>;
  if (!Object.keys(source).some((key) => normalize(key) !== key)) {
    return source;
  }
  const out: Record<string, T> = {};
  for (const [key, value] of Object.entries(source)) {
    const next = normalize(key);
    if (next !== key && hasOwn(source, next)) {
      continue;
    }
    setOwn(out as PlainRecord, next, value);
  }
  return out;
}

function normalizeProfile(profile: unknown): unknown {
  if (!isRecord(profile)) {
    return profile;
  }
  let out = mapStringField(profile, "provider", normalizeLegacyProviderId);
  if (isRecord(out.metadata)) {
    out = withField(out, "metadata", mapStringField(out.metadata, "vaultCutover", normalizeLegacyVaultCutoverMarker));
  }
  return out;
}

function normalizeProfileIdList(value: unknown): unknown {
  if (Array.isArray(value) && value.every((id) => typeof id === "string")) {
    return mapUnique(value, normalizeLegacyAuthProfileId);
  }
  return typeof value === "string" ? normalizeLegacyAuthProfileId(value) : value;
}

/**
 * An auth-profile store (`auth-profiles.json`, or the config's `auth`
 * block): profile ids as keys of `profiles` and `usageStats` (A3), the
 * providers keying `order` and `lastGood` and the ids they list (A3), each
 * profile's `provider` and `metadata.vaultCutover` (A2), and every native ref
 * (A1). `oauthRefreshFailure` is left alone: its fingerprints are keyed by
 * the held salt (A4).
 */
export function normalizeLegacyAuthProfileStore<T>(store: T): T {
  if (!isRecord(store)) {
    return store;
  }
  let out: PlainRecord = store;
  if (isRecord(out.profiles)) {
    const profiles = renameRecordKeys(out.profiles, normalizeLegacyAuthProfileId);
    let mapped: PlainRecord = profiles;
    for (const [id, profile] of Object.entries(profiles)) {
      const next = normalizeProfile(profile);
      if (next !== profile) {
        mapped = mapped === profiles ? { ...profiles } : mapped;
        setOwn(mapped, id, next);
      }
    }
    out = withField(out, "profiles", mapped);
  }
  if (isRecord(out.usageStats)) {
    out = withField(out, "usageStats", renameRecordKeys(out.usageStats, normalizeLegacyAuthProfileId));
  }
  for (const field of ["order", "lastGood"] as const) {
    const value = out[field];
    if (!isRecord(value)) {
      continue;
    }
    const keyed = renameRecordKeys(value, normalizeLegacyProviderId);
    let mapped: PlainRecord = keyed;
    for (const [provider, ids] of Object.entries(keyed)) {
      const next = normalizeProfileIdList(ids);
      if (next !== ids) {
        mapped = mapped === keyed ? { ...keyed } : mapped;
        setOwn(mapped, provider, next);
      }
    }
    out = withField(out, field, mapped);
  }
  return normalizeLegacyRefsDeep(out) as T;
}

// ---------------------------------------------------------------------------
// DB1 to DB3. 1p.db names, renamed once when the file is first opened
// (`player-one-db/schema.ts`), so this build only ever reads the new ones.

/** The meta table an older build kept its schema version and migration markers in. */
export const LEGACY_META_TABLE = "easy_meta";

/** The migration-marker key prefix an older build wrote in that table. */
export const LEGACY_MIGRATION_MARKER_PREFIX = "easy_migration:";

// ---------------------------------------------------------------------------
// SK1. Front-matter metadata keys.

/**
 * The keys an older skill or hook keeps its settings under inside its
 * `metadata:` block, in the old reader's precedence: `easy`, then
 * `openclaw` (`e8024bfa6f` `canon/frontmatter-metadata-key.ts`). Third-party
 * skills still write `openclaw`. `clawdbot` was never read and is not here.
 * Read after `player-one` by `readFrontmatterMetadataBlock`.
 */
export const LEGACY_FRONTMATTER_METADATA_KEYS: readonly string[] = ["easy", "openclaw"];

// ---------------------------------------------------------------------------
// PL1, PL2. Plugin manifests.

/**
 * A plugin's manifest file name before `1p.plugin.json`, in the old
 * resolver's precedence: `easy.plugin.json` wins when both exist
 * (`e8024bfa6f` `canon/plugin-manifest-filename.ts`). An installed plugin
 * keeps the name it was installed with; `resolvePluginManifestPathIn` reads
 * these after the new name.
 */
export const LEGACY_PLUGIN_MANIFEST_FILENAMES: readonly string[] = ["easy.plugin.json", "openclaw.plugin.json"];

/**
 * The top-level `package.json` key an older plugin or hook pack keeps its
 * block under, read after `player-one` (`compat/legacy-names.ts`).
 */
export const LEGACY_PACKAGE_MANIFEST_KEYS: readonly string[] = ["openclaw", "easy"];

// ---------------------------------------------------------------------------
// Values chat platforms send back: posted buttons, menus and modals. The
// extensions reach these through `plugin-sdk/interactive-runtime`.

/** Slack action ids and modal callback ids a posted message carries: `easy:reply_button:1`, `openclaw:<x>`. */
export const LEGACY_SLACK_ACTION_ID_PREFIXES: Readonly<Record<string, string>> = {
  "easy:": "player-one:",
  "openclaw:": "player-one:",
};

/** Slack command-argument button action ids, whole, as a posted argument menu carries them. */
export const LEGACY_SLACK_COMMAND_ARG_ACTION_IDS: Readonly<Record<string, string>> = {
  easy_cmdarg: "player_one_cmdarg",
  openclaw_cmdarg: "player_one_cmdarg",
};

/** A Slack action id or modal callback id from a posted message, as this build reads it. */
export function normalizeLegacySlackActionId(id: string): string {
  return swapPrefix(id, LEGACY_SLACK_ACTION_ID_PREFIXES);
}

/**
 * The keys a posted Mattermost button's integration context carried the
 * signed channel id under. The token is computed over the context as it
 * arrives, so a reader verifies the context first and reads the channel id
 * through these keys after; it never renames keys before the check.
 */
export const LEGACY_MATTERMOST_SIGNED_CHANNEL_ID_CONTEXT_KEYS: readonly string[] = [
  "__easy_channel_id",
  "__openclaw_channel_id",
];

/**
 * The Microsoft Teams Adaptive Card data keys an older build posted, read
 * after the new ones: a button's value (msteams `card-press.ts`) and a poll's
 * id (msteams `polls.ts`), at the top level and under `data`. Teams stores a
 * card with its message, so a press can carry these for as long as it exists.
 */
export const LEGACY_MSTEAMS_BUTTON_VALUE_KEYS: readonly string[] = ["easyButton"];
export const LEGACY_MSTEAMS_POLL_ID_KEYS: readonly string[] = ["easyPollId", "openclawPollId"];
/** The objects an older poll card nested its id in: `easy.pollId`, `easy.poll.id`, then the same under `openclaw`. */
export const LEGACY_MSTEAMS_POLL_NAMESPACES: readonly string[] = ["easy", "openclaw"];

/**
 * The display-name prefix an older build gave the Matrix devices it logged in
 * (`OpenClaw Gateway`). The homeserver keeps the name, so matrix
 * `device-health.ts` counts a device named so as one of ours, and a stale one
 * is still found and pruned. The extension keeps a copy, pinned by
 * `legacy-names.extension-parity.test.ts`.
 */
export const LEGACY_MATRIX_MANAGED_DEVICE_NAME_PREFIXES: readonly string[] = ["OpenClaw "];

// ---------------------------------------------------------------------------
// Values peers and outside callers send.

/**
 * Inbound header prefixes an older caller sends (a webhook, the voice-bot, a
 * hook script). Accepted on read; sent only beside ours, to a peer that may
 * still run an older build (a move's old instance, `backup/move/auth.ts`).
 * `wire-headers.ts` owns the mapping because it owns the new prefix.
 */
export const LEGACY_WIRE_HEADER_PREFIXES: readonly string[] = ["x-easy-", "x-openclaw-"];

/**
 * The message metadata keys a public caller declares its visitor id
 * (`{ id }`) and its kind (`{ kind }`) under, as the web SDK published before
 * the rename sends them (`@so-very-easy/web-sdk` 0.1.0). Read beside the new
 * keys (`a2a/open/visitor-declaration.ts`, `caller-declaration.ts`). They are
 * the caller's own declarations, so the open route keeps them in a stranger's
 * body exactly as it keeps the new ones.
 */
export const LEGACY_A2A_OPEN_VISITOR_METADATA_KEY = "easy.visitor";
export const LEGACY_A2A_OPEN_CALLER_METADATA_KEY = "easy.caller";

/**
 * The move code prefix an older build mints (`backup/full-contracts.ts` and
 * the UI's copy). A code from an instance on the older build is read under
 * it; this build mints only the new one. A code carries the move's secret, so
 * a scrubber that finds codes by prefix finds these too (`backup/status-tool.ts`).
 */
export const LEGACY_MOVE_CODE_PREFIXES: readonly string[] = ["easy-move-1."];

/**
 * The config redaction sentinel an older build put in place of a secret
 * (`config/redact-snapshot.ts`). An old UI tab, or a config copied out of an
 * old transcript, sends it back on write; it restores the stored secret as the
 * current sentinel does, so it is never saved as the secret itself.
 */
export const LEGACY_REDACTED_SENTINELS: readonly string[] = ["__OPENCLAW_REDACTED__"];

// ---------------------------------------------------------------------------
// V2. Vault item aliases.

/**
 * The alias prefix a dynamic-tool secret slot was attached under,
 * `easy:dynamic-tool-secret:<slot>`. Aliases live inside the encrypted item
 * metadata, so they are read under either prefix and never rewritten.
 */
export const LEGACY_DYNAMIC_TOOL_SECRET_ALIAS_PREFIX = "easy:dynamic-tool-secret:";

/**
 * The provenance source type an older build stamped on a vault item it
 * imported from the config file, and the prefix of that item's source id
 * (`<type>:<config path>`), which an auth profile bound to it also carries as
 * `metadata.vaultMigrationSource`. `vault/migration/config.ts` looks the item
 * and the profile up under it beside the new one, so a re-run finds them
 * instead of importing a duplicate, and `vault/store.ts` keeps such an item
 * legacy-exposed.
 */
export const LEGACY_CONFIG_VAULT_SOURCE_TYPE = "openclaw-config";

// ---------------------------------------------------------------------------
// V3. The Vault command launcher.

/**
 * The launcher an older build installed for an agent command that carries a
 * Vault reference (`easy-vault env API_KEY='vault:{id}' curl ...`), at
 * `/usr/local/bin/easy-vault`. The rename installed `player-one-vault` in its
 * place and removed the old binary, so a command copied from a skill, a note
 * or a scheduled task written before the rename named a program that no
 * longer exists, and the gateway, which finds the mediated segment by the
 * launcher's name, read its references as sitting outside any launcher.
 */
export const LEGACY_VAULT_LAUNCHER_NAMES: readonly string[] = ["easy-vault"];

/** The launcher this build installs, by the name the exec tool finds it under. */
const VAULT_LAUNCHER_NAME = "player-one-vault";

/**
 * Each old launcher standing as a command word (at the start of the command
 * or of a pipeline, list or subshell, bare, quoted or under
 * `/usr/local/bin/`), captured with what precedes it so only the name moves.
 */
const LEGACY_VAULT_LAUNCHER_COMMAND = new RegExp(
  String.raw`(^|[;&|(\n])([ \t]*)(['"]?)((?:/usr/local/bin/)?)(?:${LEGACY_VAULT_LAUNCHER_NAMES.map((name) =>
    name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"),
  ).join("|")})\3(?=$|[\s;&|()])`,
  "gu",
);

/**
 * A shell command with each old Vault launcher in command position spelled
 * as this build's: `easy-vault env K='vault:{id}' cmd` becomes
 * `player-one-vault env K='vault:{id}' cmd`, and
 * `/usr/local/bin/easy-vault` becomes `/usr/local/bin/player-one-vault`.
 * Exact: an argument that merely names the old launcher
 * (`systemctl status easy-vault`, `cat easy-vault.log`) is left alone. The
 * same string comes back when nothing needed renaming.
 */
export function normalizeLegacyVaultLauncherCommand(command: string): string {
  return command.replace(
    LEGACY_VAULT_LAUNCHER_COMMAND,
    (_match, lead: string, space: string, quote: string, dir: string) =>
      `${lead}${space}${quote}${dir}${VAULT_LAUNCHER_NAME}${quote}`,
  );
}

// ---------------------------------------------------------------------------
// The hosted interactive-page shim and the site's name.

/**
 * The shim file an older build served to a hosted page (`hosting`), and the
 * global it defined. Pages an agent wrote load it by this name and call this
 * global, so it is served beside `__1p.js` (`agents/tools/host-site.ts`).
 */
export const LEGACY_HOST_SITE_SHIM_FILE = "__easy.js";
export const LEGACY_HOST_SITE_SHIM_GLOBAL = "Easy";

/**
 * The product's default site names before the current one, which every
 * Branding save on an older build stored: "Easy" (ruling 45) and "Player One"
 * (until the product became Arc, 17 Nov 2026). A site still named one of them
 * never chose a name: it reads as the current default, Arc, and keeps the
 * product's icon (`branding/defaults.ts`, `platform/site-settings.ts` and the
 * UI's `generate-icon.ts`). The list only grows: a name is never taken off it.
 */
export const LEGACY_DEFAULT_SITE_NAMES: readonly string[] = ["Easy", "Player One"];

// ---------------------------------------------------------------------------
// The web UI's browser storage. The UI imports these by a relative path, as it
// does the transcript keys, moves each value to its new name when it first
// loads, and deletes the old one.

/**
 * localStorage key prefixes: a chat's unsent draft, its durable outbox, and the
 * upload checkpoints, a single key that matches as its own prefix.
 */
export const LEGACY_UI_STORAGE_KEY_PREFIXES: Readonly<Record<string, string>> = {
  "agency-agent:composer-draft:": "player-one:composer-draft:",
  "agency-agent:chat-queue:": "player-one:chat-queue:",
  "agency-agent:upload-checkpoints": "player-one:upload-checkpoints",
};

/** The localStorage key of the device token the gateway issued at pairing. */
export const LEGACY_UI_DEVICE_AUTH_STORAGE_KEY = "easy-device-auth";

/** The IndexedDB database a voice recording waits in until it is sent. */
export const LEGACY_UI_VOICE_MEDIA_DATABASE_NAME = "easy:voice-media";

// ---------------------------------------------------------------------------
// C2 to C10. The config file.

/**
 * The config file's name and the CLI's command name before `1p.json` and `1p`.
 * An older chat's transcript names them where an agent edited the config or
 * restarted the gateway, and `agents/subagent-orphan-recovery.ts` recognises
 * such a turn by them as well as by the new names.
 */
export const LEGACY_CONFIG_FILENAMES: readonly string[] = ["easy.json", "openclaw.json"];
export const LEGACY_CLI_COMMAND_NAMES: readonly string[] = ["easy", "openclaw"];

// ---------------------------------------------------------------------------
// D1. Paths under an old config home.

/** The config-home directory names an older build used, newest first (D1). */
export const LEGACY_CONFIG_HOME_DIRNAMES: readonly string[] = [".easy", ".openclaw", ".clawdbot", ".moldbot"];

/**
 * A whole-value path an older build stored under its config home, as this
 * build's (D1): with `configHome` at `/home/u/.1p`, `/home/u/.openclaw/x` and
 * `~/.easy/x` become `/home/u/.1p/x` and `~/.1p/x`. The old homes are
 * siblings of `configHome`; on a host the window left them as links to it, so
 * both spellings name the same files, and only the new one is written back.
 * A string that only contains an old path, or a path under any other
 * `.openclaw`, comes back as it is.
 */
export function normalizeLegacyConfigHomePath(value: string, configHome: string): string {
  const scheme = value.startsWith("file://") ? "file://" : "";
  const rest = value.slice(scheme.length);
  const cut = configHome.lastIndexOf("/");
  if (cut <= 0) {
    return value;
  }
  const home = configHome.slice(0, cut);
  const tildeHome = `~/${configHome.slice(cut + 1)}`;
  for (const dirname of LEGACY_CONFIG_HOME_DIRNAMES) {
    for (const [from, to] of [
      [`${home}/${dirname}`, configHome],
      [`~/${dirname}`, tildeHome],
    ]) {
      // path-comparison-allow: how a stored string was WRITTEN, not where it points. A `~/` value is not
      // a resolvable path, and this leaf imports nothing (the UI reads it), so `canon/paths.ts` is out of reach.
      if (rest === from || rest.startsWith(`${from}/`)) {
        return `${scheme}${to}${rest.slice(from.length)}`;
      }
    }
  }
  return value;
}

/**
 * An agent entry (`agents.list[]`, or the `agent` of an `agents/<id>/agent.json`)
 * with its `workspace` and `agentDir` read under this build's config home.
 */
export function normalizeLegacyAgentEntryPaths<T>(entry: T, configHome: string): T {
  if (!isRecord(entry)) {
    return entry;
  }
  const path = (value: string) => normalizeLegacyConfigHomePath(value, configHome);
  return mapStringField(mapStringField(entry, "workspace", path), "agentDir", path) as T;
}

/** Apply `map` to `record[key]` when the key is there. */
function mapAt(record: PlainRecord, key: string, map: (value: unknown) => unknown): PlainRecord {
  return hasOwn(record, key) ? withField(record, key, map(record[key])) : record;
}

/** `map` applied one level down, at `key`, when the value is an object. */
function within(key: string, map: (value: unknown) => unknown): (value: unknown) => unknown {
  return (value) => (isRecord(value) ? mapAt(value, key, map) : value);
}

/** A string list mapped element by element, duplicates dropped. */
function eachString(normalize: (value: string) => string): (value: unknown) => unknown {
  return (value) =>
    Array.isArray(value) && value.every((item) => typeof item === "string") ? mapUnique(value, normalize) : value;
}

/** A record with its keys mapped. */
function eachKey(normalize: (key: string) => string): (value: unknown) => unknown {
  return (value) => (isRecord(value) ? renameRecordKeys(value, normalize) : value);
}

/**
 * A config object (`1p.json` with its includes resolved, or a candidate a
 * write validates), as this build reads it. Called once, before schema
 * validation (`config/validation.ts`), so the strict schema sees new
 * spellings and a write persists them:
 *   - every native vault and connection ref (C2);
 *   - `browser.defaultProfile`, the `browser.profiles` keys and drivers (C3
 *     to C5) and `nodeHost.browserProxy.allowProfiles` (C6);
 *   - the plugin ids in `plugins.entries`, `plugins.installs`,
 *     `plugins.allow` and `plugins.deny` (C10);
 *   - the skill ids in `skills.allowBundled` and the `skills.entries` keys
 *     (C8);
 *   - the `models.providers` and `agents.defaults.models` keys, and the
 *     `auth` block as an auth-profile store (C9);
 *   - the env names in `env.vars` and on `env` itself (C1, by D5);
 *   - with `configHome`, `agents.defaults.workspace` and each
 *     `agents.list[]` entry's `workspace` and `agentDir` under an old config
 *     home (D1). Agent files are read through the same entry map.
 * Tool groups (C7) and an agent's own skill list are read where they are
 * expanded, so agent files and per-agent overrides are covered too.
 */
export function normalizeLegacyConfig<T>(config: T, options: { configHome?: string } = {}): T {
  if (!isRecord(config)) {
    return config;
  }
  let out: PlainRecord = normalizeLegacyRefsDeep(config);
  out = mapAt(out, "browser", (browser) => {
    if (!isRecord(browser)) {
      return browser;
    }
    const named = mapStringField(browser, "defaultProfile", normalizeLegacyBrowserProfileName);
    return isRecord(named.profiles)
      ? withField(named, "profiles", normalizeLegacyBrowserProfiles(named.profiles))
      : named;
  });
  out = mapAt(
    out,
    "nodeHost",
    within("browserProxy", within("allowProfiles", eachString(normalizeLegacyBrowserProfileName))),
  );
  out = mapAt(out, "plugins", (plugins) => {
    let next = plugins;
    for (const key of ["entries", "installs"]) {
      next = within(key, eachKey(normalizeLegacyPluginId))(next);
    }
    for (const key of ["allow", "deny"]) {
      next = within(key, eachString(normalizeLegacyPluginId))(next);
    }
    return next;
  });
  out = mapAt(out, "skills", (skills) =>
    within(
      "entries",
      eachKey(normalizeLegacySkillId),
    )(within("allowBundled", eachString(normalizeLegacySkillId))(skills)),
  );
  out = mapAt(out, "models", within("providers", eachKey(normalizeLegacyProviderId)));
  out = mapAt(out, "agents", within("defaults", within("models", eachKey(normalizeLegacyModelRef))));
  out = mapAt(out, "auth", normalizeLegacyAuthProfileStore);
  out = mapAt(out, "env", normalizeLegacyConfigEnv);
  const configHome = options.configHome;
  if (configHome) {
    const agentPaths = (entry: unknown) => normalizeLegacyAgentEntryPaths(entry, configHome);
    out = mapAt(out, "agents", (agents) =>
      within("list", (list) => (Array.isArray(list) ? mapEach(list, agentPaths) : list))(
        within("defaults", agentPaths)(agents),
      ),
    );
  }
  return out as T;
}

/** A list mapped element by element, the same array when nothing changed. */
function mapEach(values: readonly unknown[], map: (value: unknown) => unknown): unknown[] {
  let out: unknown[] | undefined;
  values.forEach((value, index) => {
    const next = map(value);
    if (next !== value) {
      out ??= [...values];
      out[index] = next;
    }
  });
  return out ?? (values as unknown[]);
}

// ---------------------------------------------------------------------------
// Held stored formats. Names that cannot be read both ways: they sit inside a
// MAC, a key derivation or an AEAD's associated data, or another program
// checks them byte for byte. They keep their first spelling for everyone, new
// installs included. Each owner exports its own under the name below; the
// bytes are pinned by `held-stored-formats.test.ts` and listed in
// private-repo/1p/plans/rename-player-one/sections/02-the-sweep.md#what-the-sweep-never-writes. The Mattermost button key and the
// voice-bot's own copy of its labels are the two that cannot import this
// module, and are pinned by source there instead.

/** The vault record AEAD label (`vault/crypto.ts`): every stored vault row authenticates against it. */
export const VAULT_RECORD_CONTEXT_LABEL = "easy-vault";

/**
 * The A2A metadata bag an older build writes its envelope and file offers
 * under (`a2a/wire/metadata-key.ts`). Read from a peer that has not yet
 * upgraded, and stripped from a stranger's body wherever the new key is.
 */
export const LEGACY_A2A_METADATA_KEY = "easy.a2a";

/** HKDF salt of a speaker's A2A subject id (`a2a/instance-hmac.ts`): peers key our agents by the digest. */
export const A2A_SUBJECT_HMAC_PURPOSE = "easy.a2a.subject";

/** HKDF salt of a public-link visitor's declared id (`a2a/instance-hmac.ts`): visitor contacts are filed by it. */
export const A2A_OPEN_VISITOR_HMAC_PURPOSE = "easy.a2a.open.visitor";

/** HKDF info of the A2A pairing proof key (`a2a/pairing/proof.ts`): both sides of a pairing derive it. */
export const A2A_PAIRING_PROOF_KEY_LABEL = "easy-a2a-pair-proof-key";

/** First field of every A2A pairing proof transcript (`a2a/pairing/proof.ts`), held with the key label. */
export const A2A_PAIRING_PROOF_TRANSCRIPT_LABEL = "easy-a2a-pair-proof-transcript";

/** The A2A request signature tag (`a2a/request-auth.ts`): inside every peer's signature base. */
export const A2A_SIGNATURE_TAG = "easy-a2a-v1";

/** HMAC message of the voice-bot credential (`voice/gateway-identity.ts`; the voice-bot's `tests/test_voice_auth.py` derives it too). */
export const VOICE_BOT_CREDENTIAL_LABEL = "easy-voice-bot-credential-v1";

/** First line of a signed voice call start (`voice/gateway-identity.ts`; `auth.py` `START_PROOF_LABEL`). */
export const VOICE_START_PROOF_LABEL = "easy-voice-start-v1";

/** Salt of a refresh credential's fingerprint (`agents/auth-profiles/oauth-refresh-failure.ts`): stored failure state is keyed by it. */
export const OAUTH_REFRESH_CREDENTIAL_HASH_SALT = "easy-oauth-refresh-v1";

/** Version tag every move request signature starts with (`backup/move/auth.ts`): the two instances may run different builds. */
export const MOVE_SIGNATURE_LABEL = "easy-move-1";

/** HMAC message the move request-signing key is derived under (`backup/move/auth.ts`): the old instance stores the key. */
export const MOVE_SIGNING_KEY_LABEL = "easy-move-1 request signing";

/**
 * Prefix of the IndexedDB databases Matrix end-to-end crypto keeps its keys in
 * (matrix `client/create-client.ts`, whose copy `held-stored-formats.test.ts`
 * pins). rust-crypto opens its stores by this name, and the on-disk snapshot
 * they are restored from files each database under it, so a new name would
 * open empty stores and the next snapshot would drop every room key.
 */
export const MATRIX_CRYPTO_DATABASE_PREFIX = "openclaw-matrix-";

/** First line of every payload signed for the APNs push relay (`infra/push-apns.relay.ts`), a separately deployed service. */
export const APNS_RELAY_SEND_SIGNATURE_LABEL = "openclaw-relay-send-v1";

/** The header names the APNs push relay reads (`canon/wire-headers.ts`), outside our header family. */
export const APNS_RELAY_DEVICE_ID_HEADER = "x-openclaw-gateway-device-id";
export const APNS_RELAY_SIGNATURE_HEADER = "x-openclaw-gateway-signature";
export const APNS_RELAY_SIGNED_AT_HEADER = "x-openclaw-gateway-signed-at-ms";

/**
 * The auth profile id an earlier build linked the platform's Groq key as
 * (`vault/managed-infrastructure-credentials.ts` finds and removes that row
 * at boot by this exact id). Read only, never written.
 */
export const LEGACY_MANAGED_GROQ_PROFILE_ID = "groq:easy-infrastructure";

/**
 * What outside services know us by (held third-party names, RULES.md section
 * 5): the attribution OpenAI and OpenRouter receive
 * (`agents/provider-attribution.ts`; the OpenAI originator is checked against
 * the Codex client) and the referrer xAI's OAuth flow is registered with
 * (`agents/auth-profiles/oauth-start.ts`). Renaming them is the vendor's
 * change to make, not ours.
 */
export const PROVIDER_ATTRIBUTION_PRODUCT = "OpenClaw";
export const PROVIDER_ATTRIBUTION_ORIGINATOR = "openclaw";
export const OPENROUTER_ATTRIBUTION_REFERER = "https://openclaw.ai";
export const XAI_OAUTH_REFERRER = "openclaw";

/**
 * Another publisher's npm package: the Google plugin an older image installed
 * globally. `config/container-bootstrap.ts` drops its load paths once the
 * package is gone, and its `plugins.entries` record once no path names it.
 * The name is the publisher's, so it never renames.
 */
export const ALFE_GOOGLE_PLUGIN_PACKAGE = "@alfe.ai/openclaw-google";

/**
 * The DNS-SD service type the gateway is advertised under, without its `_`
 * and protocol (`_openclaw-gw._tcp`). Installed native node apps browse for
 * this type, so every build advertises it, new installs included
 * (`infra/bonjour.ts`, `infra/widearea-dns.ts`), and discovery browses it
 * beside the new type (`infra/gateway-service-types.ts`).
 */
export const NATIVE_APP_GATEWAY_SERVICE_TYPE = "openclaw-gw";

/**
 * The config-home directory name a flow trigger's id hashes its FLOW.md path
 * under (`flowdown/store/trigger-registry.ts`). Every stored
 * `flow_trigger_state.id` is a digest of a path in `~/.openclaw`; the host
 * step moves that tree to `~/.1p`, so a `.1p` segment is hashed as this one and
 * a moved flow keeps the id its state, fire count and on or off are filed under.
 */
export const FLOW_TRIGGER_ID_STATE_DIRNAME = ".openclaw";

/**
 * The environment names a flow artifact compiled by an older build reads its
 * run context and input under, keyed by the name this build sets
 * (`flowdown/runtime/artifact-runner.ts`). The runner sets both for such an
 * artifact, so an old-compiled flow keeps its input without a recompile
 * (ruling 46, under ruling 45). It goes once every flow is recompiled.
 */
export const LEGACY_FLOW_ARTIFACT_ENV_NAMES: Readonly<Record<string, string>> = {
  PLAYER_ONE_RUN_ID: "EASY_RUN_ID",
  PLAYER_ONE_WORKSPACE_ID: "EASY_WORKSPACE_ID",
  PLAYER_ONE_FLOW_NAME: "EASY_FLOW_NAME",
  PLAYER_ONE_AGENT_ID: "EASY_AGENT_ID",
  PLAYER_ONE_INVOCATION_REASON: "EASY_INVOCATION_REASON",
  PLAYER_ONE_FLOW_INPUT_JSON: "EASY_FLOW_INPUT_JSON",
  PLAYER_ONE_FLOW_INPUT_PATH: "EASY_FLOW_INPUT_PATH",
  PLAYER_ONE_RESUME_EVENT_JSON: "EASY_RESUME_EVENT_JSON",
  PLAYER_ONE_RESUME_EVENT_PATH: "EASY_RESUME_EVENT_PATH",
};

/**
 * The environment names a flow provider's process read before the rename,
 * keyed by the name this build sets (`flowdown/runtime/provider-supervisor.ts`).
 * Provider code is written by an agent and carries no build version, so the
 * supervisor sets both, always (ruling 46, under ruling 45).
 */
export const LEGACY_FLOW_PROVIDER_ENV_NAMES: Readonly<Record<string, string>> = {
  PLAYER_ONE_WORKSPACE_ID: "EASY_WORKSPACE_ID",
  PLAYER_ONE_RUNTIME_GATEWAY_URL: "EASY_RUNTIME_GATEWAY_URL",
  PLAYER_ONE_RUNTIME_GATEWAY_CAPABILITY: "EASY_RUNTIME_GATEWAY_CAPABILITY",
};

/**
 * The environment names an agent's shell command read before the rename,
 * keyed by the name this build sets (`agents/bash-tools.exec-runtime.ts`,
 * `agents/bash-tools.exec.ts`): the exec marker and the cron job id, which the
 * old build set under both of its spellings, and the tool tree, which it
 * passed on from the gateway's own environment. Workspace scripts and shell
 * startup files on both hosts read them and carry no build version, so exec
 * sets every one, always.
 */
export const LEGACY_EXEC_ENV_NAMES: Readonly<Record<string, readonly string[]>> = {
  PLAYER_ONE_SHELL: ["EASY_SHELL", "OPENCLAW_SHELL"],
  PLAYER_ONE_CRON_JOB_ID: ["EASY_CRON_JOB_ID", "OPENCLAW_CRON_JOB_ID"],
  PLAYER_ONE_TOOLS: ["EASY_TOOLS"],
};

/**
 * `env` with each old name in `names` set to the value of the new name it is
 * keyed under, where that one is set, for a process that may read either.
 * The same object comes back when nothing needed setting.
 */
export function withLegacyEnvNames(
  env: Readonly<Record<string, string>>,
  names: Readonly<Record<string, string | readonly string[]>>,
): Record<string, string> {
  let out: Record<string, string> | undefined;
  for (const [name, legacy] of Object.entries(names)) {
    const value = hasOwn(env, name) ? env[name] : undefined;
    if (typeof value !== "string") {
      continue;
    }
    for (const legacyName of typeof legacy === "string" ? [legacy] : legacy) {
      if (env[legacyName] !== value) {
        out ??= { ...env };
        out[legacyName] = value;
      }
    }
  }
  return out ?? (env as Record<string, string>);
}

/**
 * Platform credentials under the names an older build set them by
 * (`vault/platform-credential-env.ts`). A host or container that still sets
 * one must not hand it to an agent's child process, so the deny-list keeps
 * them beside the new names.
 */
export const LEGACY_PLATFORM_CREDENTIAL_ENV_NAMES: readonly string[] = [
  "CLAWDBOT_GATEWAY_PASSWORD",
  "CLAWDBOT_GATEWAY_TOKEN",
  "EASY_ADMIN_INSTANCE_TOKEN",
  "EASY_GATEWAY_PASSWORD",
  "EASY_GATEWAY_TOKEN",
  "EASY_INTERNAL_SECRET",
  "EASY_RUNTIME_GATEWAY_CAPABILITY",
  "EASY_RUNTIME_GATEWAY_TOKEN",
  "EASY_SEED_PASSWORD",
  "OPENCLAW_GATEWAY_PASSWORD",
  "OPENCLAW_GATEWAY_TOKEN",
];

/** The vault capability prefixes an older build set (`vault/platform-credential-env.ts`). */
export const LEGACY_PLATFORM_CREDENTIAL_ENV_PREFIXES: readonly string[] = ["EASY_VAULT_", "OPENCLAW_VAULT_"];

// ---------------------------------------------------------------------------
// D5, C1. Env names the config sets: the keys of `env.vars`, and the names set
// on `env` itself, which the config applies the same way. This build reads
// only `PLAYER_ONE_*` names, so a setting stored under an old one would stop
// applying without a word.

/**
 * The prefixes an older build's env names carry, in the order the old build
 * ranked them: when two old names land on one new name, the earlier prefix
 * wins. `EASY_X` beat `OPENCLAW_X`, as `applyEasyEnvAliases` had it, and the
 * old readers consulted a `CLAWDBOT_` name after both
 * (`EASY_GATEWAY_TOKEN || CLAWDBOT_GATEWAY_TOKEN`). That ranking is how D5's
 * `CLAWDBOT_GATEWAY_TOKEN` becomes `PLAYER_ONE_GATEWAY_TOKEN` only when no
 * other spelling of that token is set.
 */
export const LEGACY_ENV_NAME_PREFIXES: readonly string[] = ["EASY_", "OPENCLAW_", "CLAWDBOT_"];

/** The prefix an old env name takes in place of its own. */
const PLAYER_ONE_ENV_NAME_PREFIX = "PLAYER_ONE_";

/**
 * Old env names that do not simply swap their prefix (D5). The old public
 * origin, `OPENCLAW_GATEWAY_URL`, and `CLAWDBOT_GATEWAY_URL`, its older twin,
 * are the new listen URL; the old internal sidecar URL, `EASY_GATEWAY_URL`,
 * is the new gateway URL. The two are never merged.
 */
export const LEGACY_ENV_NAMES: Readonly<Record<string, string>> = {
  OPENCLAW_GATEWAY_URL: "PLAYER_ONE_GATEWAY_LISTEN_URL",
  CLAWDBOT_GATEWAY_URL: "PLAYER_ONE_GATEWAY_LISTEN_URL",
  EASY_GATEWAY_LISTEN_URL: "PLAYER_ONE_GATEWAY_LISTEN_URL",
  EASY_GATEWAY_URL: "PLAYER_ONE_GATEWAY_URL",
};

/** What follows an old prefix in a name this module renames. */
const ENV_NAME_REST = /^[A-Z0-9_]+$/u;

/** An env name, as this build reads it. A name without an old prefix comes back as it is. */
export function normalizeLegacyEnvName(name: string): string {
  const named = lookup(LEGACY_ENV_NAMES, name);
  if (named !== undefined) {
    return named;
  }
  const prefix = LEGACY_ENV_NAME_PREFIXES.find((candidate) => name.startsWith(candidate));
  const rest = prefix === undefined ? "" : name.slice(prefix.length);
  return ENV_NAME_REST.test(rest) ? `${PLAYER_ONE_ENV_NAME_PREFIX}${rest}` : name;
}

/** A value a name carries. An empty or blank string is none, as the old build's env reads had it. */
function isSetEnvValue(value: unknown): boolean {
  return typeof value === "string" ? value.trim() !== "" : value !== undefined && value !== null;
}

/**
 * For each new name an old one lands on, looking at `records` together, the
 * old name whose value it takes. A new name already set in any of them takes
 * none, so it wins. Between old names, one with a value beats a blank one,
 * then the prefix's place in `LEGACY_ENV_NAME_PREFIXES` decides, then the
 * name. Undefined when no record holds an old name.
 */
function legacyEnvNameWinners(records: readonly PlainRecord[]): Map<string, string> | undefined {
  const candidates = new Map<string, Map<string, boolean>>();
  for (const record of records) {
    for (const [key, value] of Object.entries(record)) {
      const next = normalizeLegacyEnvName(key);
      if (next === key) {
        continue;
      }
      const names = candidates.get(next) ?? new Map<string, boolean>();
      names.set(key, names.get(key) === true || isSetEnvValue(value));
      candidates.set(next, names);
    }
  }
  if (candidates.size === 0) {
    return undefined;
  }
  const winners = new Map<string, string>();
  for (const [next, names] of candidates) {
    if (records.some((record) => hasOwn(record, next) && isSetEnvValue(record[next]))) {
      continue;
    }
    const rank = (name: string) =>
      (names.get(name) ? 0 : LEGACY_ENV_NAME_PREFIXES.length) +
      LEGACY_ENV_NAME_PREFIXES.findIndex((prefix) => name.startsWith(prefix));
    // Only the first is wanted, so take the least rather than sort: the UI
    // compiles this file against ES2022, which has no toSorted.
    const before = (a: string, b: string) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0);
    const winner = [...names.keys()].reduce((best, name) => (before(name, best) < 0 ? name : best));
    winners.set(next, winner);
  }
  return winners;
}

/**
 * `record` with each old env name in it renamed in its place when it is the
 * winner for its new name, and dropped when it is not. A blank new name gives
 * way to a winner beside it. The same object comes back when the record holds
 * no old name.
 */
function renameLegacyEnvNames<T>(record: Record<string, T>, winners: ReadonlyMap<string, string>): Record<string, T> {
  if (Object.keys(record).every((key) => normalizeLegacyEnvName(key) === key)) {
    return record;
  }
  const out: Record<string, T> = {};
  for (const [key, value] of Object.entries(record)) {
    const next = normalizeLegacyEnvName(key);
    if (next !== key) {
      if (winners.get(next) === key) {
        setOwn(out as PlainRecord, next, value);
      }
      continue;
    }
    const winner = winners.get(key);
    if (winner !== undefined && hasOwn(record, winner)) {
      continue;
    }
    setOwn(out as PlainRecord, key, value);
  }
  return out;
}

/**
 * A record keyed by env name with each old name renamed in its place (D5). A
 * name already set under its new spelling wins and the old one is dropped;
 * between old names that land on one new name, the old build's ranking picks
 * (`legacyEnvNameWinners`) and the rest are dropped. Every other key
 * (`shellEnv`, `vars`, an operator's own `MY_TOKEN`) is left as it is. The
 * same object comes back when nothing needed renaming.
 */
export function normalizeLegacyEnvNames<T>(record: Readonly<Record<string, T>>): Record<string, T> {
  const source = record as Record<string, T>;
  const winners = legacyEnvNameWinners([source as PlainRecord]);
  return winners === undefined ? source : renameLegacyEnvNames(source, winners);
}

/**
 * A config's `env` block with its env names as this build reads them: the
 * names set on `env` itself and the keys of `env.vars` (C1). The two are
 * ranked together, since both reach one environment (a new name in either
 * beats an old name in either, and `EASY_X` on `env` beats `OPENCLAW_X` in
 * `env.vars` as it would the other way round); a name that is the same in
 * both keeps the config's own order, `env` over `env.vars`. Config
 * validation runs it through `normalizeLegacyConfig`, and
 * `config/config-env-vars.ts` runs it on the block it applies to the process
 * environment, which at boot is the file as read, before validation.
 */
export function normalizeLegacyConfigEnv<T>(env: T): T {
  if (!isRecord(env)) {
    return env;
  }
  const vars = isRecord(env.vars) ? env.vars : undefined;
  const winners = legacyEnvNameWinners(vars === undefined ? [env] : [env, vars]);
  if (winners === undefined) {
    return env;
  }
  const named = renameLegacyEnvNames(env, winners);
  return (vars === undefined ? named : withField(named, "vars", renameLegacyEnvNames(vars, winners))) as T;
}

/**
 * The config-home directory names an older build used, either of which was
 * the real directory on a given host (mai's was `.easy`, host.example.com's `.openclaw`).
 * A flow trigger registered after the 2026-09-02 resolver flip hashed its
 * FLOW.md's real path, so its stored id may be a digest under either name;
 * `flowdown/store/trigger-registry.ts` adopts a row stored under each onto the
 * held id once. rclone names a bisync pair's listings after its local path the
 * same way, and `workspaces/bisync-listing-adoption.ts` renames the listings a
 * pair left under either name once, before its next pass.
 */
export const LEGACY_STATE_DIRNAMES: readonly string[] = [".easy", ".openclaw"];
