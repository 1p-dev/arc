// The operator's confirmation before an agent applies an import.
//
// `import_apply` hands the agent this card; the agent shows it with `ui_show`
// exactly as given, and ends its turn. Only the operator's own chat can press a
// card (the press acceptor's operator check), so an answered card is the
// operator's answer, never the model's word that they agreed. The second
// `import_apply` call names the card, and the apply goes ahead only when the
// stored card is the one handed out, word for word, for this import and this
// exact plan, in this chat, answered with its one final action. "Word for
// word" is in the form `ui_show` stores, which is the card catalogue's
// normalised one (a Button's `label` becomes a `child` Text): the expected
// card is put through the same normalisation before the two are compared.
//
// The words are the tool's, written from the plan: which kinds of thing are
// added and replaced, and whether secrets come with them. An agent that wrote
// them could put "Allow notifications?" on a card that restores agents and
// skills, and the operator's press would mean nothing. Pure.

import { chatKindOf } from "../../sessions/session-key-utils.js";
import type { CardRecord } from "../../ui-cards/types.js";
import type {
  FullRestoreLeftOut,
  ImportAccountPools,
  ImportChatKind,
  RestoreItemNameGroup,
  RestoreUnrestoredGroup,
} from "../full-contracts.js";
import { BACKUP_NAME_LIMIT, cleanBackupName, PREVIEW_ITEM_PROBLEM_WORDS } from "../progress.js";
import { CHAT_CHOICE_RESTORE, importPoolLines } from "./import-pool-lines.js";

export const IMPORT_CONFIRM_ACTION = "import";
const IMPORT_CONFIRM_LABEL = "Import";
const FULL_RESTORE_CONFIRM_LABEL = "Restore";

/** Per kind of item (`chat`, `agent`, `skill`, ...): how many the plan adds and replaces. */
export type KindCounts = Record<
  string,
  {
    create: number;
    overwrite: number;
    /** Chats only: how many of those are cron runs (scheduled runs), so the card can split them out. */
    cron?: { create: number; overwrite: number };
  }
>;

/** Where the incoming items go and what happens on a clash: the choices the one yes covers. */
export type ImportOrganisation = {
  /** Each planned project: its name in the backup, and the project here it lands in, or the new one it becomes. */
  projects: Array<{ from: string; to: string; isNew: boolean; matchedByName?: true }>;
  /** The rule for an item already here, and any rule of its own a kind has. */
  clash: { byDefault: "skip" | "overwrite"; byKind: Record<string, "skip" | "overwrite"> };
  /** Memory Spaces and workspaces the plan replaces: the name here, and the backup's when it differs. */
  replaced: Array<{ kind: string; name: string; incoming?: string }>;
  /** Kinds the backup holds that the plan brings none of. */
  kindsLeftOut: string[];
};

/** What the card reads of a plan warning (`ImportWarning`, `planner.ts`). */
type PlanWarningFacts = {
  code: string;
  sourceName?: string;
  neverBuilt?: true;
  replacedFlows?: readonly string[];
  agentName?: string;
  memoryName?: string;
};

export type ImportConfirmFacts = {
  importId: string;
  planDigest: string;
  kinds: KindCounts;
  /** Items the plan leaves as they are (already here, or not selected). */
  untouched: number;
  /**
   * On a full restore: every non-instance item that won't be restored, grouped
   * by why, in place of the generic untouched count.
   */
  notRestored?: FullRestoreLeftOut;
  /** The plan's warnings; the card words the ones on what an import changes beyond the items it names. */
  warnings?: readonly PlanWarningFacts[];
  /** Chats left out by `exceptKinds` (including their child chats), counted by chat kind. */
  leftOutChatKinds?: Partial<Record<ImportChatKind, number>>;
  /** Non-instance items left out of the plan (by `except` or `select`), counted by entity kind (excluding chats already counted in `leftOutChatKinds`). */
  leftOutByKind?: Record<string, number>;
  /** Planned items whose owning agent no longer exists (soft `orphan_agent`), counted by entity kind. */
  orphanAgentByKind?: Record<string, number>;
  /** True when the plan applies the `instance` part (a full restore, not a merge). */
  fullRestore?: boolean;
  /** Where the backup comes from: proven host for a pull, or archive's own label for uploaded parts. */
  source?: string | null;
  /** How the backup arrived, so the card distinguishes a proven pull host from the archive's self-reported label. */
  sourceKind?: "pull" | "archive";
  /** True when a full restore overwrites built-in agents, spaces or projects on this Arc. */
  replacesBuiltIns?: boolean;
  /** True when this import was unlocked using a Vault item on this Arc (which stays). */
  hasUnlockVaultItem?: boolean;
  /** True when this import's move code came from a Vault item on this Arc (which stays). */
  hasMoveCodeVaultItem?: boolean;
  /** False when a full restore leaves no usable AI provider keys on the restored Arc. Defaults to true when omitted. */
  hasProviderKeys?: boolean;
  /** Colliding backup chats kept (not restored) during a full restore because the asking chat stays. */
  skippedCollidingChats?: ReadonlyArray<{ sessionKey: string; name: string }>;
  /** Additional automations switched off on a merge (flow schedules and active jobs). */
  switchedOff?: { flowSchedules?: number; activeJobs?: number };
  /** Imported scheduled tasks on a merge whose delivery channel isn't set up on this Arc. */
  missingDeliveryChannelTasks?: number;
  includesSecrets: boolean;
  organisation?: ImportOrganisation;
  /** What a merge does to who pays, from the plan. */
  accountPools?: ImportAccountPools;
};

/** The most entries a card names in one list; the rest are counted. */
export const CARD_LIST_LIMIT = 5;

/**
 * A name someone else chose (the backup's, another chat's, the agent's), made
 * safe to show inside the card's markdown: no control, format or bidi
 * characters, no markdown or link syntax, no quotes of its own to close the
 * card's, whitespace collapsed and its length capped. Empty when nothing
 * printable is left.
 */
export function quoted(name: string): string {
  return cleanBackupName(name);
}

/** A text's code points, so a cut never splits a character in two. */
export function codePointsOf(text: string): string[] {
  const points: string[] = [];
  for (const point of text) {
    points.push(point);
  }
  return points;
}

function q(name: string): string {
  return `\u201C${quoted(name) || "unnamed"}\u201D`;
}

/** A list of at most CARD_LIST_LIMIT entries, the rest counted. */
function capped(entries: readonly string[]): string {
  const shown = entries.slice(0, CARD_LIST_LIMIT);
  const more = entries.length - shown.length;
  return more > 0 ? `${shown.join("; ")}; and ${more} more` : shown.join("; ");
}

function kindPlural(kind: string): string {
  return (KIND_NAMES[kind] ?? [kind, kind])[1];
}

function ruleWords(rule: "skip" | "overwrite"): string {
  return rule === "overwrite" ? "replaced" : "kept";
}

/** The card's lines on where things go and what happens on a clash, in a fixed order. */
function organisationLines(organisation: ImportOrganisation, leftOutByKind?: Record<string, number>): string[] {
  const lines: string[] = [];
  if (organisation.projects.length > 0) {
    const formatProject = (project: ImportOrganisation["projects"][number]): string =>
      project.isNew
        ? `${q(project.from)} as a new project ${q(project.to)}`
        : project.matchedByName
          ? `${q(project.from)} \u2192 ${q(project.to)} (same name)`
          : `${q(project.from)} into ${q(project.to)}`;
    const sameName = organisation.projects.filter((project) => !project.isNew && project.matchedByName);
    const other = organisation.projects.filter((project) => project.isNew || !project.matchedByName);
    // Every project matched automatically by name stays visible on the card so the one yes covers it.
    const entries = [...sameName.map(formatProject), ...other.map(formatProject)];
    const limit = Math.max(CARD_LIST_LIMIT, sameName.length);
    const shown = entries.slice(0, limit);
    const more = entries.length - shown.length;
    lines.push(`Projects: ${more > 0 ? `${shown.join("; ")}; and ${more} more` : shown.join("; ")}.`);
  }
  const { byDefault, byKind } = organisation.clash;
  const exceptions = Object.keys(byKind)
    .toSorted()
    .filter((kind) => kind !== "chat")
    .map((kind) => `${kindPlural(kind)} ${ruleWords(byKind[kind])}`);
  lines.push(
    `Items already here: ${ruleWords(byDefault)}${exceptions.length > 0 ? `, except ${capped(exceptions)}` : ""}; chats already here are always kept.`,
  );
  if (organisation.replaced.length > 0) {
    const entries = organisation.replaced.map(
      (item) =>
        `${(KIND_NAMES[item.kind] ?? [item.kind])[0]} ${q(item.name)}${item.incoming === undefined ? "" : ` (the backup's ${q(item.incoming)})`}`,
    );
    lines.push(`Replaced with the backup's: ${capped(entries)}.`);
  }
  const remainingLeftOutKinds = organisation.kindsLeftOut.filter(
    (kind) => !(leftOutByKind && (leftOutByKind[kind] ?? 0) > 0),
  );
  if (remainingLeftOutKinds.length > 0) {
    const leftOut = remainingLeftOutKinds
      .toSorted()
      .map((kind) => (kind === "instance" ? "the backup's own instance settings" : kindPlural(kind)));
    lines.push(`Not brought, by choice: ${capped(leftOut)}.`);
  }
  return lines;
}

export type ImportConfirmCard = {
  title: string;
  summary: string;
  components: Array<Record<string, unknown>>;
  data: { importId: string; planDigest: string; fullRestore?: boolean; hasProviderKeys?: boolean };
  finalActions: string[];
};

const KIND_NAMES: Record<string, [string, string]> = {
  chat: ["chat", "chats"],
  agent: ["agent", "agents"],
  skill: ["shared skill", "shared skills"],
  projectSkill: ["project skill", "project skills"],
  systemNote: ["skill note", "skill notes"],
  workspace: ["workspace", "workspaces"],
  job: ["job", "jobs"],
  flow: ["flow", "flows"],
  flowProvider: ["flow provider", "flow providers"],
  memorySystem: ["Memory Space", "Memory Spaces"],
  scheduledTask: ["scheduled task", "scheduled tasks"],
  contactList: ["contact list", "contact lists"],
  instance: ["set of instance settings", "sets of instance settings"],
};

export function countsByKind(operations: ReadonlyArray<{ sourceKey: string; operation: string }>): KindCounts {
  const kinds: KindCounts = {};
  for (const { sourceKey, operation } of operations) {
    if (operation !== "create" && operation !== "overwrite") {
      continue;
    }
    const kind = sourceKey.slice(0, Math.max(0, sourceKey.indexOf(":"))) || sourceKey;
    kinds[kind] ??= { create: 0, overwrite: 0 };
    kinds[kind][operation] += 1;
    if (kind === "chat" && chatKindOf(sourceKey.slice("chat:".length)) === "cron") {
      kinds[kind].cron ??= { create: 0, overwrite: 0 };
      kinds[kind].cron[operation] += 1;
    }
  }
  return kinds;
}

function named(kind: string, count: number): string {
  const [one, many] = KIND_NAMES[kind] ?? [kind, kind];
  return `${count} ${count === 1 ? one : many}`;
}

function listed(kinds: KindCounts, operation: "create" | "overwrite"): string {
  return Object.keys(kinds)
    .toSorted()
    .filter((kind) => kinds[kind][operation] > 0)
    .map((kind) => {
      const text = named(kind, kinds[kind][operation]);
      const cron = kind === "chat" ? (kinds[kind].cron?.[operation] ?? 0) : 0;
      return cron > 0 ? `${text}, of which ${cron} ${cron === 1 ? "scheduled run" : "scheduled runs"}` : text;
    })
    .join(", ");
}

const CHAT_KIND_NAMES: Record<ImportChatKind, [string, string]> = {
  cron: ["cron run", "cron runs"],
  helper: ["helper chat", "helper chats"],
  user: ["user chat", "user chats"],
};

const CHAT_KIND_ORDER: readonly ImportChatKind[] = ["cron", "helper", "user"];

/** Human-readable count of chats left out by kind, e.g. "214 cron runs and 40 helper chats", or null when none. */
export function formatLeftOutChatKinds(counts: Partial<Record<ImportChatKind, number>> | undefined): string | null {
  if (!counts) {
    return null;
  }
  const parts: string[] = [];
  for (const kind of CHAT_KIND_ORDER) {
    const count = counts[kind] ?? 0;
    if (count > 0) {
      const [one, many] = CHAT_KIND_NAMES[kind];
      parts.push(`${count} ${count === 1 ? one : many}`);
    }
  }
  if (parts.length === 0) {
    return null;
  }
  return joinAnd(parts);
}

/** Human-readable count of all left-out items by kind, combining chat-kind filter counts and explicit leave-outs. */
export function formatLeftOutItems(
  leftOutChatKinds: Partial<Record<ImportChatKind, number>> | undefined,
  leftOutByKind: Record<string, number> | undefined,
): string | null {
  const parts: string[] = [];
  if (leftOutChatKinds) {
    for (const kind of CHAT_KIND_ORDER) {
      const count = leftOutChatKinds[kind] ?? 0;
      if (count > 0) {
        const [one, many] = CHAT_KIND_NAMES[kind];
        parts.push(`${count} ${count === 1 ? one : many}`);
      }
    }
  }
  if (leftOutByKind) {
    for (const kind of Object.keys(leftOutByKind).toSorted()) {
      const count = leftOutByKind[kind] ?? 0;
      if (count > 0) {
        parts.push(named(kind, count));
      }
    }
  }
  return parts.length > 0 ? joinAnd(parts) : null;
}

function joinAnd(parts: readonly string[]): string {
  if (parts.length <= 1) {
    return parts[0] ?? "";
  }
  if (parts.length === 2) {
    return `${parts[0]} and ${parts[1]}`;
  }
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

const ORPHAN_KIND_ORDER = ["chat", "workspace", "job", "scheduledTask"] as const;

/**
 * One plain sentence when items from deleted/unregistered agents come in as
 * they are (both full restore and merge). Null when there are none.
 */
export function formatOrphanAgentItemsLine(counts: Record<string, number> | undefined): string | null {
  if (!counts) {
    return null;
  }
  const orderedKinds = [
    ...ORPHAN_KIND_ORDER.filter((kind) => (counts[kind] ?? 0) > 0),
    ...Object.keys(counts)
      .filter((kind) => !(ORPHAN_KIND_ORDER as readonly string[]).includes(kind) && (counts[kind] ?? 0) > 0)
      .toSorted(),
  ];
  if (orderedKinds.length === 0) {
    return null;
  }
  let total = 0;
  const parts = orderedKinds.map((kind) => {
    const count = counts[kind] ?? 0;
    total += count;
    return named(kind, count);
  });
  return total === 1
    ? `${parts[0]} from an agent that no longer exists comes in as it is.`
    : `${joinAnd(parts)} from agents that no longer exist come in as they are.`;
}

/**
 * One sentence on a merge when the plan brings automations that arrive switched
 * off (scheduled tasks, declared flow schedules, and active jobs). Absent on a
 * full restore (which restores states via Go live) or when none come in.
 */
function switchedOffMergeLine(facts: ImportConfirmFacts): string | null {
  const isFullRestore =
    facts.fullRestore === true || (facts.kinds.instance?.create ?? 0) + (facts.kinds.instance?.overwrite ?? 0) > 0;
  if (isFullRestore) {
    return null;
  }
  const scheduledTasks = (facts.kinds.scheduledTask?.create ?? 0) + (facts.kinds.scheduledTask?.overwrite ?? 0);
  const flowSchedules = facts.switchedOff?.flowSchedules ?? 0;
  const activeJobs = facts.switchedOff?.activeJobs ?? 0;
  const parts: string[] = [];
  let total = 0;
  if (scheduledTasks > 0) {
    parts.push(`${scheduledTasks} ${scheduledTasks === 1 ? "scheduled task" : "scheduled tasks"}`);
    total += scheduledTasks;
  }
  if (flowSchedules > 0) {
    parts.push(`${flowSchedules} ${flowSchedules === 1 ? "flow schedule" : "flow schedules"}`);
    total += flowSchedules;
  }
  if (activeJobs > 0) {
    parts.push(`${activeJobs} ${activeJobs === 1 ? "job" : "jobs"}`);
    total += activeJobs;
  }
  if (parts.length === 0) {
    return null;
  }
  const verb = parts.length === 1 && total === 1 ? "comes" : "come";
  return `${joinAnd(parts)} ${verb} in switched off; turn on the ones you want.`;
}

/**
 * One sentence on a merge when imported scheduled tasks deliver to a channel
 * this Arc doesn't have set up. Absent on a full restore or when none do.
 */
function missingDeliveryChannelMergeLine(facts: ImportConfirmFacts): string | null {
  const isFullRestore =
    facts.fullRestore === true || (facts.kinds.instance?.create ?? 0) + (facts.kinds.instance?.overwrite ?? 0) > 0;
  if (isFullRestore) {
    return null;
  }
  const count = facts.missingDeliveryChannelTasks ?? 0;
  if (count <= 0) {
    return null;
  }
  return count === 1
    ? "1 imported scheduled task delivers to a channel this Arc doesn't have."
    : `${count} imported scheduled tasks deliver to a channel this Arc doesn't have.`;
}

/**
 * A proven pull host (`new URL(origin).host`, e.g. `www.example.com:8443`),
 * safe for card markdown without stripping a `www.` hostname prefix.
 */
function quotedPullHost(host: string): string {
  const plain = host
    .normalize("NFKC")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")
    .replace(/[^A-Za-z0-9._:-]/gu, "")
    .trim();
  const points = codePointsOf(plain);
  return points.length > BACKUP_NAME_LIMIT ? `${points.slice(0, BACKUP_NAME_LIMIT - 1).join("")}…` : plain;
}

function fullRestoreOpeningLines(facts: ImportConfirmFacts): string[] {
  const cleanSource = facts.source
    ? facts.sourceKind === "pull"
      ? quotedPullHost(facts.source)
      : quoted(facts.source)
    : "";
  const copyOf = !cleanSource
    ? "this backup"
    : facts.sourceKind === "pull"
      ? `\u201C${cleanSource}\u201D`
      : `the backup from \u201C${cleanSource}\u201D`;
  const replacedScope = facts.replacesBuiltIns
    ? "This Arc's provider and model settings are replaced by the backup's, along with its settings and built-in agents, spaces and projects"
    : "This Arc's provider and model settings are replaced by the backup's, along with its settings";
  const stays =
    facts.hasUnlockVaultItem && facts.hasMoveCodeVaultItem
      ? "this chat and the move and unlock Vault items stay"
      : facts.hasUnlockVaultItem
        ? "this chat and the unlock Vault item stay"
        : facts.hasMoveCodeVaultItem
          ? "this chat and the move-code Vault item stay"
          : "this chat stays";
  const hasProviderKeys = facts.hasProviderKeys !== false;
  // This restore goes live without another question, so the old Arc has to be named here. Bot tokens come across only
  // with secrets, scheduled tasks always.
  const stopTheOldArc = [
    `**If the old Arc is still running, stop it before you press ${FULL_RESTORE_CONFIRM_LABEL}.**`,
    ...(facts.includesSecrets
      ? [
          "Otherwise both can answer on the same bots and run the same scheduled tasks.",
          "An account can also be signed out of one of them.",
        ]
      : ["Otherwise both can run the same scheduled tasks."]),
  ];
  const lines = [
    `Full restore: this Arc becomes a copy of ${copyOf}.`,
    `${replacedScope}; ${stays}.`,
    ...(hasProviderKeys
      ? [...stopTheOldArc, "The Arc restarts and goes live on its own, and I'll report here when it's back."]
      : [
          "This backup has no AI provider keys: after the restart, connect a provider before your agents can answer.",
          ...stopTheOldArc,
          "The Arc restarts and goes live on its own. The outcome shows on the Backups page and in this chat once a provider is connected.",
        ]),
  ];
  const skipped = facts.skippedCollidingChats ?? [];
  if (skipped.length > 0) {
    const names = capped(skipped.map((chat) => q(chat.name)));
    lines.push(
      skipped.length === 1
        ? `1 chat from the backup (${names}) is not restored because this chat stays.`
        : `${skipped.length} chats from the backup (${names}) are not restored because this chat stays.`,
    );
  }
  return lines;
}

/** The warning in words, for the agent's card. The page words it in `describePlanWarning` (ui, `ImportsPanel.tsx`): keep the two alike. */
function planWarningWords({
  code,
  sourceName,
  neverBuilt,
  replacedFlows,
  agentName,
  memoryName,
}: PlanWarningFacts): string | null {
  const name = quoted(sourceName ?? "") || "unnamed";
  const build = neverBuilt ? "build it" : "build it again";
  switch (code) {
    case "contact_list_other_id":
      return `The contact list ‘${name}’ is already here under another id. A flow from this backup that uses it won't find it. Ask an agent to set the flow to the list that's here and ${build}.`;
    case "flow_provider_other_id":
      return `The flow provider ‘${name}’ is already here under another id. A flow from this backup that uses it by its id won't find it. Ask an agent to set the flow to the provider that's here and ${build}.`;
    case "flow_provider_new_id":
      return `The flow provider ‘${name}’ gets a new id here, because another provider already has its id. A flow from this backup that uses it by its id won't find it. Ask an agent to set the flow to ‘${name}’ and ${build}.`;
    case "agent_files_replaced":
      return `${name}'s own files, such as its role, and its skills are replaced by the backup's. That includes any file at the top of its workspace with the same name. Everything else in the workspace stays.`;
    case "agent_joins_folder":
      return `${name} will work in a workspace that is already here. Of ${name}'s own files, such as its role, and its skills, only what is missing there is added. Flows and Memory Spaces you import into that workspace are added or replaced as you chose for each.`;
    case "agent_joins_replaced":
      return `${name} will work in a workspace that is already here. Files in it that are also in the backup are replaced, except where something else here stays.`;
    case "flow_replaces_other": {
      const others = replacedFlows ?? [];
      const listed = joinAnd(others.map((flow) => `‘${quoted(flow) || "unnamed"}’`));
      return `The flow ‘${name}’ from this backup uses the same folder as ${others.length > 1 ? "other flows" : "another flow"} here, ${listed}, and will replace ${others.length > 1 ? "them" : "it"}. To keep ${listed}, choose “Keep what's here” for ‘${name}’.`;
    }
    case "workspace_beside":
      return `The backup's workspace ‘${name}’ comes in as a workspace of its own, beside the one ${quoted(agentName ?? "") || "its agent"} uses here. Look there for the files it brings.`;
    case "agent_shares_folder": {
      const other = quoted(agentName ?? "") || "unnamed";
      return `${name} and ${other} use the same folder here. Overwriting ${name} also replaces ${other}'s role and other files of its own.`;
    }
    case "workspace_is_memory":
      return `‘${name}’ is also the Memory Space ‘${quoted(memoryName ?? "") || "unnamed"}’ here, which this import doesn't replace. So no files from the backup are written there.`;
    case "agent_in_memory":
      return `${name} works in the folder of the Memory Space ‘${quoted(memoryName ?? "") || "unnamed"}’, which this import doesn't replace. So ${name}'s role, other files and skills from the backup aren't written there.`;
    case "agent_stays":
      return `${quoted(agentName ?? "") || "The agent"} stays as it is. So the backup's files for its role, knowledge and skills aren't written, nor any other file at the top of its workspace. The backup's other files for this workspace are written, except where something else here stays.`;
    case "agent_memory_taken": {
      const agent = quoted(agentName ?? "") || "unnamed";
      return `${agent} already has its own Memory Space here, ‘${quoted(memoryName ?? "") || "unnamed"}’, and an agent can have only one. To import the rest, leave out the Memory Space ‘${name}’ from this backup.`;
    }
    default:
      return null;
  }
}

/** The warnings in words, kind by kind; past the most a card lists of one kind, the rest are counted. */
export function planWarningLines(warnings: readonly PlanWarningFacts[]): string[] {
  return [...new Set(warnings.map(({ code }) => code))].flatMap((code) => {
    const lines = warnings.filter((warning) => warning.code === code).flatMap((item) => planWarningWords(item) ?? []);
    const more = lines.length - CARD_LIST_LIMIT;
    return more > 0 ? [...lines.slice(0, CARD_LIST_LIMIT), `The same is true of ${more} more.`] : lines;
  });
}

/** Arc's own static item labels, shown without quotation marks. */
const OWN_ITEM_LABELS: ReadonlySet<string> = new Set([
  "Engram",
  "its workspace",
  "Engram's workspace",
  "an agent",
  "a workspace",
  "a Memory Space",
  "a contact list",
  "a job",
  "a flow",
  "a flow provider",
  "a scheduled task",
  "a shared skill",
  "a project skill",
  "a skill note",
  "a chat",
  "an untitled chat",
  "an item",
]);

function cardItemLabel(name: string): string {
  if (OWN_ITEM_LABELS.has(name)) {
    return name;
  }
  return q(name);
}

function cardCappedNames(names: readonly string[], total: number): string {
  if (total > CARD_LIST_LIMIT) {
    const shown = names.slice(0, CARD_LIST_LIMIT);
    return `${shown.join(", ")} and ${total - shown.length} more`;
  }
  return joinAnd(names);
}

function formatNameGroupLine(
  group: RestoreItemNameGroup | undefined,
  singularLead: string,
  pluralLead: string,
  singularTail = "",
  pluralTail = singularTail,
): string | null {
  if (!group) {
    return null;
  }
  const total = Math.max(group.total, group.names.length);
  if (total === 0 || group.names.length === 0) {
    return null;
  }
  const labels = group.names.map(cardItemLabel);
  const lead = total === 1 ? singularLead : pluralLead;
  const tail = total === 1 ? singularTail : pluralTail;
  return `${lead} ${cardCappedNames(labels, total)}.${tail}`;
}

function formatOtherGroupLine(group: RestoreUnrestoredGroup): string | null {
  const total = Math.max(group.total, group.items.length);
  if (total === 0 || group.items.length === 0) {
    return null;
  }
  const labels = group.items.map((item) => {
    const label = cardItemLabel(item.name);
    const reason = item.problem ? PREVIEW_ITEM_PROBLEM_WORDS[item.problem] : undefined;
    return reason ? `${label} (${reason})` : label;
  });
  return `Won't be restored: ${cardCappedNames(labels, total)}.`;
}

function formatCardNotRestoredLines(notRestored: FullRestoreLeftOut): string[] {
  const lines: string[] = [];
  const engram = formatNameGroupLine(
    notRestored.engram,
    "Left as it is here:",
    "Left as they are here:",
    " Every Arc keeps its own.",
  );
  if (engram) {
    lines.push(engram);
  }
  const alreadyHere = formatNameGroupLine(
    notRestored.alreadyHere,
    "Kept as it is here, not replaced by the backup's:",
    "Kept as they are here, not replaced by the backup's:",
  );
  if (alreadyHere) {
    lines.push(alreadyHere);
  }
  const collidingChats = formatNameGroupLine(
    notRestored.collidingChats,
    "Won't be restored, because this Arc already has a chat in its place:",
    "Won't be restored, because this Arc already has chats in their place:",
    " It is still in the backup.",
    " They are still in the backup.",
  );
  if (collidingChats) {
    lines.push(collidingChats);
  }
  const missingDep = formatNameGroupLine(
    notRestored.missingDep,
    "Won't be restored, because something it needs is missing:",
    "Won't be restored, because something they need is missing:",
  );
  if (missingDep) {
    lines.push(missingDep);
  }
  const other = formatOtherGroupLine(notRestored.other);
  if (other) {
    lines.push(other);
  }
  return lines;
}

export function importConfirmCard(facts: ImportConfirmFacts): ImportConfirmCard {
  const isFullRestore =
    facts.fullRestore === true || (facts.kinds.instance?.create ?? 0) + (facts.kinds.instance?.overwrite ?? 0) > 0;
  const isMergeOfFullBackup = !isFullRestore && facts.organisation?.kindsLeftOut.includes("instance") === true;
  const added = listed(facts.kinds, "create");
  const replaced = listed(facts.kinds, "overwrite");
  const leftOut = formatLeftOutItems(facts.leftOutChatKinds, facts.leftOutByKind);
  const orphanLine = formatOrphanAgentItemsLine(facts.orphanAgentByKind);
  const switchedOffLine = switchedOffMergeLine(facts);
  const missingDeliveryLine = missingDeliveryChannelMergeLine(facts);
  const notRestoredLines =
    isFullRestore && facts.notRestored
      ? formatCardNotRestoredLines(facts.notRestored)
      : facts.untouched > 0
        ? [`Leaves ${facts.untouched} item${facts.untouched === 1 ? "" : "s"} as they are.`]
        : [];
  const lines = [
    ...(isFullRestore ? fullRestoreOpeningLines(facts) : []),
    ...(isMergeOfFullBackup ? ["Merge: this Arc keeps its own settings."] : []),
    added ? `Adds **${added}**.` : "Adds nothing.",
    ...(replaced ? [`Replaces **${replaced}** already here.`] : []),
    ...notRestoredLines,
    ...(leftOut ? [`Leaves out ${leftOut}.`] : []),
    ...(orphanLine ? [orphanLine] : []),
    ...(!isFullRestore && facts.organisation ? organisationLines(facts.organisation, facts.leftOutByKind) : []),
    ...(switchedOffLine ? [switchedOffLine] : []),
    ...(missingDeliveryLine ? [missingDeliveryLine] : []),
    ...planWarningLines(facts.warnings ?? []),
    // Last, so no list above can push it out of sight.
    ...(facts.includesSecrets
      ? ["**Includes secrets**: connected accounts, keys and vault items are written too."]
      : []),
  ];
  const poolLines = isFullRestore
    ? (facts.kinds.chat?.create ?? 0) > 0
      ? [CHAT_CHOICE_RESTORE]
      : []
    : importPoolLines(facts.accountPools, q, CARD_LIST_LIMIT);
  const onlyChats = Object.keys(facts.kinds).every((kind) => kind === "chat") && !replaced;
  const title = isFullRestore
    ? "Full restore this Arc?"
    : isMergeOfFullBackup
      ? "Merge into this Arc?"
      : onlyChats
        ? "Import these chats?"
        : "Import these items?";
  return {
    title,
    summary: lines.join(" "),
    components: [
      { id: "root", component: "Column", children: [...(poolLines.length > 0 ? ["pools"] : []), "actions"] },
      // Who pays, apart from the summary and one line each: the card draws a line break as one.
      ...(poolLines.length > 0
        ? [{ id: "pools", component: "Text", variant: "body", text: ["**Account pools**", ...poolLines].join("\n") }]
        : []),
      { id: "actions", component: "Row", children: ["confirm"], justify: "end" },
      {
        id: "confirm",
        component: "Button",
        variant: "primary",
        label: isFullRestore ? FULL_RESTORE_CONFIRM_LABEL : IMPORT_CONFIRM_LABEL,
        action: { event: { name: IMPORT_CONFIRM_ACTION } },
      },
    ],
    data: {
      importId: facts.importId,
      planDigest: facts.planDigest,
      ...(isFullRestore
        ? { fullRestore: true, ...(facts.hasProviderKeys === false ? { hasProviderKeys: false } : {}) }
        : {}),
    },
    finalActions: [IMPORT_CONFIRM_ACTION],
  };
}

/**
 * The card catalogue's normalisation of a component list, as `ui_show` stores it
 * (`validateCardStructure`), or null when the list does not validate. Injected:
 * the catalogue is a large module the tools' eager half does not load.
 */
export type NormalizeCardComponents = (
  components: ReadonlyArray<Record<string, unknown>>,
) => ReadonlyArray<Record<string, unknown>> | null;

export type ImportConfirmCheck =
  | { ok: true }
  | {
      ok: false;
      reason: "unknown_card" | "other_chat" | "not_this_card" | "not_this_plan" | "not_answered";
    };

/** What the operator sees and what a press means: ids, kinds, children, actions and every label. */
function shape(components: ReadonlyArray<Record<string, unknown>>): string {
  return JSON.stringify(
    components
      .map((component) => ({
        id: component.id,
        component: component.component,
        children: component.children ?? null,
        child: component.child ?? null,
        action: component.action ?? null,
        label: component.label ?? null,
        text: component.text ?? null,
      }))
      .toSorted((a, b) => String(a.id).localeCompare(String(b.id))),
  );
}

export function checkImportConfirmation(params: {
  card: CardRecord | null;
  sessionKey: string;
  expected: ImportConfirmCard;
  sameSession: (a: string, b: string) => boolean;
  normalize: NormalizeCardComponents;
}): ImportConfirmCheck {
  const { card, expected } = params;
  if (!card) {
    return { ok: false, reason: "unknown_card" };
  }
  if (!params.sameSession(card.sessionKey, params.sessionKey)) {
    return { ok: false, reason: "other_chat" };
  }
  const finalActions = [...card.finalActions].toSorted();
  const shown = params.normalize(expected.components);
  if (
    !shown ||
    card.title !== expected.title ||
    (card.summary ?? "") !== expected.summary ||
    JSON.stringify(finalActions) !== JSON.stringify(expected.finalActions) ||
    shape(card.spec.components) !== shape(shown)
  ) {
    return { ok: false, reason: "not_this_card" };
  }
  if (
    card.data.importId !== expected.data.importId ||
    card.data.planDigest !== expected.data.planDigest ||
    Boolean(card.data.fullRestore) !== Boolean(expected.data.fullRestore) ||
    (card.data.hasProviderKeys === false) !== (expected.data.hasProviderKeys === false)
  ) {
    return { ok: false, reason: "not_this_plan" };
  }
  return card.state === "answered" ? { ok: true } : { ok: false, reason: "not_answered" };
}
