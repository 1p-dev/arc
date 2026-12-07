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

import type { CardRecord } from "../../ui-cards/types.js";
import type { ImportChatKind } from "../full-contracts.js";

export const IMPORT_CONFIRM_ACTION = "import";
const IMPORT_CONFIRM_LABEL = "Import";

/** Per kind of item (`chat`, `agent`, `skill`, ...): how many the plan adds and replaces. */
export type KindCounts = Record<string, { create: number; overwrite: number }>;

export type ImportConfirmFacts = {
  importId: string;
  planDigest: string;
  kinds: KindCounts;
  /** Items the plan leaves as they are (already here, or not selected). */
  untouched: number;
  /** Chats left out by `exceptKinds` (including their child chats), counted by chat kind. */
  leftOutChatKinds?: Partial<Record<ImportChatKind, number>>;
  includesSecrets: boolean;
};

export type ImportConfirmCard = {
  title: string;
  summary: string;
  components: Array<Record<string, unknown>>;
  data: { importId: string; planDigest: string };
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
    .map((kind) => named(kind, kinds[kind][operation]))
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
  if (parts.length === 1) {
    return parts[0];
  }
  if (parts.length === 2) {
    return `${parts[0]} and ${parts[1]}`;
  }
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

export function importConfirmCard(facts: ImportConfirmFacts): ImportConfirmCard {
  const added = listed(facts.kinds, "create");
  const replaced = listed(facts.kinds, "overwrite");
  const leftOut = formatLeftOutChatKinds(facts.leftOutChatKinds);
  const lines = [
    added ? `Adds **${added}**.` : "Adds nothing.",
    ...(replaced ? [`Replaces **${replaced}** already here.`] : []),
    ...(facts.untouched > 0 ? [`Leaves ${facts.untouched} item${facts.untouched === 1 ? "" : "s"} as they are.`] : []),
    ...(leftOut ? [`Leaves out ${leftOut}.`] : []),
    ...(facts.includesSecrets
      ? ["**Includes secrets**: connected accounts, keys and vault items are written too."]
      : []),
  ];
  const onlyChats = Object.keys(facts.kinds).every((kind) => kind === "chat") && !replaced;
  return {
    title: onlyChats ? "Import these chats?" : "Import these items?",
    summary: lines.join(" "),
    components: [
      { id: "root", component: "Column", children: ["actions"] },
      { id: "actions", component: "Row", children: ["confirm"], justify: "end" },
      {
        id: "confirm",
        component: "Button",
        variant: "primary",
        label: IMPORT_CONFIRM_LABEL,
        action: { event: { name: IMPORT_CONFIRM_ACTION } },
      },
    ],
    data: { importId: facts.importId, planDigest: facts.planDigest },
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
  if (card.data.importId !== expected.data.importId || card.data.planDigest !== expected.data.planDigest) {
    return { ok: false, reason: "not_this_plan" };
  }
  return card.state === "answered" ? { ok: true } : { ok: false, reason: "not_answered" };
}
