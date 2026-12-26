/** Words of the Inbox entry's part on accounts and models: who pays, then what changes at a limit or a failure. */

import { ROUTING_PREDICATE_PROVIDERS } from "../../agents/routing/providers.js";
import { harnessDefinitionOf } from "../../canon/harnesses/index.js";
import type { RoutingRule } from "../../config/types.model-routing.js";
import type { ChatAccountChange, PlacedAccountChange, PlacedUse, SingleModelRule } from "./account-cases.js";
import { bullets, type EntryText, names } from "./wording.js";
import type { SkippedEntries } from "./written-entries.js";

export type AccountChanges = {
  /** The day of the update, as the entry writes it. */
  since: string;
  picked: ChatAccountChange[];
  placed: PlacedAccountChange[];
  channelStarts: string[];
  poolStepsIn: string[];
  listOrders: string[];
  singleModelRules: SingleModelRule[];
  skipped: SkippedEntries[];
};

type AccountName = (profileId: string) => string;

const READABLE_ID = /^[A-Za-z0-9_.:@-]+$/;

function ruleName(rule: RoutingRule): string {
  const parts = rule.when.map(({ provider, op = "eq", value }) => {
    const is = op === "eq" ? "is" : op === "in" ? "is any of" : "matches";
    return `${ROUTING_PREDICATE_PROVIDERS[provider]?.label ?? provider} ${is} ${[value].flat().join(", ")}`;
  });
  return `**${parts.join(" and ")}** (\`${rule.id}\`)`;
}

function pickedLine(change: ChatAccountChange, since: string, account: AccountName): string {
  const id = READABLE_ID.test(change.before) ? `@${change.before}` : "";
  const from = change.rule
    ? `routing rule ${ruleName(change.rule)}`
    : change.namedBy === "pool"
      ? "your pool's routing"
      : change.namedBy === "chat"
        ? "this chat's own routing"
        : "your default model";
  const now = change.onRouter
    ? "pays for its messages and for scheduled jobs in it that have no model of their own."
    : "pays for its messages, for scheduled jobs in it that have no model of their own, and for side questions (`/btw`).";
  const before = change.onRouter
    ? "paid for messages from the web app and for those jobs."
    : "paid for messages from the web app, for those jobs and for side questions.";
  const stays = id ? "; the chat then stays on that account even if the default names another one later" : "";
  const limit = change.poolStepsIn
    ? " At the saved account's limit, its pool's others now answer before the next model."
    : "";
  return `Chat **${change.chat}**: since the update on ${since}, **${account(change.now)}**, the account saved for this chat, ${now} Before, **${account(change.before)}**, the account ${from} names, ${before} To let it pay for everything there, channel messages included, send this in that chat: \`/model ${change.model}${id}\`${stays}.${limit}`;
}

const PLACED_USES: Record<PlacedUse, string> = {
  web: "its messages from the web app",
  side: "side questions (`/btw`)",
};

function placedLine(change: PlacedAccountChange, since: string, account: AccountName): string {
  const uses = change.uses.map((use) => PLACED_USES[use]).join(" and for ");
  const said =
    `Chat **${change.chat}**: since the update on ${since}, **${account(change.now)}**, the account this chat is on, pays for ${uses}. ` +
    `Before, **${account(change.before)}**, the account your routing names, paid.`;
  const where = change.onChannel ? "in that chat on its channel" : "in that chat";
  return READABLE_ID.test(change.before)
    ? `${said} To let **${account(change.before)}** pay again, send this ${where}: \`/model ${change.model}@${change.before}\`. The chat then stays on that account, for all its messages, even if your routing names another one later.`
    : said;
}

/** The conditions a chat's next model was never looked up with, for a message on a channel. */
const NOT_ASKED_ON_CHANNELS = new Set(["channel", "surface", "voice", "project", "pool"]);

/** Which entries Arc leaves out now. It says that another account may pay, never which one did. */
function skippedLine(change: SkippedEntries, since: string, account: AccountName): string {
  const { entries, rule, poolRouting, chat, auto, when } = change;
  const place = chat
    ? `Chat **${chat}**: its own routing`
    : rule
      ? `Routing rule ${ruleName(rule)}`
      : poolRouting
        ? `The routing of pool **${poolRouting}**`
        : "Your default model list";
  const listed = entries.map(({ harness, model, account: id }) => {
    const on = id ? ` on **${account(id)}**` : "";
    return `\`${model}\`${on} for ${harnessDefinitionOf(harness)?.displayName ?? harness}`;
  });
  const [one, it] = entries.length === 1 ? ["an entry", "it"] : ["entries", "them"];
  const has = `${place} has ${one} set to run on a coding harness: ${names(listed)}.`;
  if (when === "fails") {
    const who = chat
      ? "this chat no longer goes"
      : rule?.when.some(({ provider }) => NOT_ASKED_ON_CHANNELS.has(provider))
        ? "messages from the web app and jobs on Arc no longer go"
        : "chats and jobs that follow the list on Arc no longer go";
    return (
      `${has} Since the update on ${since}, ${who} on to ${it} when a model ahead can't answer. ` +
      "Another account may then pay than before, or there may be no answer."
    );
  }
  const who = chat
    ? "this chat leaves"
    : auto
      ? "Auto pick on Arc leaves"
      : "chats and jobs that follow the list on Arc leave";
  const pick = entries.find(({ account: id, unpickable }) => !unpickable && (!id || READABLE_ID.test(id)));
  const [on, at] = pick?.account ? [` on **${account(pick.account)}**`, `@${pick.account}`] : ["", ""];
  const back = pick
    ? ` To use \`${pick.model}\`${on} in ${chat ? "this" : "one"} chat, send this there: \`/model ${pick.model}${at}\`.`
    : "";
  return `${has} Since the update on ${since}, ${who} ${it} out, so another account may pay than before.${back}`;
}

const line = (values: string[], text: (list: string) => string): string[] =>
  values.length > 0 ? [text(names(values))] : [];

function channelStartLines(changes: AccountChanges, account: AccountName): string[] {
  return line(
    changes.channelStarts.map(account),
    (list) =>
      `Where your routing names an account for a channel (${list}), new chats there in that account's pool start on it. Before, they could start on another account of the pool.`,
  );
}

function limitLines(changes: AccountChanges, account: AccountName): string[] {
  return [
    ...line(
      changes.poolStepsIn.map(account),
      (list) =>
        `When an account your routing names (${list}) reaches its limit, the other accounts of its pool answer before the next model. On channels, the next available one in the pool's order goes first (reserved accounts go last).`,
    ),
    ...line(
      changes.listOrders.map((model) => `\`${model}\``),
      (list) => `Where a list names one model on several accounts (${list}), channels ask them in the list's order.`,
    ),
  ];
}

function modelPart(rules: SingleModelRule[], since: string, skipped: string[]): string[] {
  const lines = rules.map(({ rule, model, behindRule, behindPool, further, harnessToo }) => {
    const list = behindRule
      ? `routing rule ${ruleName(behindRule)}`
      : behindPool
        ? "your pool's routing"
        : "your general default";
    const next = behindRule || behindPool ? `another model from ${list}` : `the next model of ${list}`;
    const before = further ? `a model further down ${list} could be tried` : `${next} could answer`;
    return `Routing rule ${ruleName(rule)} lists one model${harnessToo ? " for chats that run on Arc" : ""}, \`${model}\`. Since the update on ${since}, a message in a chat that follows this rule can end with an error when that model can't answer. Before, ${before}.`;
  });
  const convert = rules.some(({ rule }) => "list" in rule.use)
    ? "choose **convert it to an inline chain** if the rule uses a named list, "
    : "";
  const step = `To keep getting answers, open Admin, **Routing & Models**. Under Advanced Routing rules choose **Edit rule**, ${convert}add a second model and choose **Done**.`;
  return lines.length + skipped.length > 0
    ? ["**When a model fails**", bullets([...lines, ...skipped]), ...(lines.length > 0 ? [step] : [])]
    : [];
}

const ENTRY_STEP =
  "To take an account off a routing entry, open Admin, **Routing & Models**, remove the row and add the model again.";
export const LIMIT_STEP =
  "To keep an account from stepping in, open Admin, **Accounts & Pools**, and have it used only when you pick it. If it is also in another pool, you can take it out of this one instead; taking it out of its only pool disconnects it. A coding harness you allowed to use an account that bills can still use it.";

/** "Who pays" only where another account pays from the start, not from a limit on. */
function whatChanged(changes: AccountChanges): string {
  if (changes.picked.length + changes.placed.length + changes.channelStarts.length > 0) {
    return "who pays";
  }
  const atLimit = changes.poolStepsIn.length + changes.listOrders.length > 0;
  const atFailure = changes.singleModelRules.length > 0;
  const what =
    atLimit && atFailure
      ? ["what happens at a limit or when a model fails"]
      : [
          ...(atLimit ? ["what happens at an account's limit"] : []),
          ...(atFailure ? ["what happens when a model fails"] : []),
        ];
  return [...(changes.skipped.length > 0 ? ["how Arc reads a model list"] : []), ...what].join(" and ");
}

/** `billing`: the accounts that can pay after the changes and add to a bill, by id. */
export function accountUpgradeText(
  changes: AccountChanges,
  account: AccountName,
  billing: string[],
  unread: string[] = [],
): EntryText | undefined {
  const { since } = changes;
  const byChat = [
    ...changes.picked.map((change) => pickedLine(change, since, account)),
    ...changes.placed.map((change) => placedLine(change, since, account)),
  ];
  const skippedLines = (when: SkippedEntries["when"]) =>
    changes.skipped.filter((change) => change.when === when).map((change) => skippedLine(change, since, account));
  const starts = channelStartLines(changes, account);
  const mayPay = [...starts, ...skippedLines("first")];
  const atLimit = limitLines(changes, account);
  const paying = [
    ...(byChat.length > 0 ? ["**Another account pays**", bullets(byChat)] : []),
    ...(mayPay.length > 0 ? ["**Another account may pay**", bullets(mayPay)] : []),
    ...(starts.length > 0 && atLimit.length === 0 ? [ENTRY_STEP] : []),
    ...(atLimit.length > 0
      ? ["**When an account reaches its limit**", bullets(atLimit), `${ENTRY_STEP} ${LIMIT_STEP}`]
      : []),
  ];
  const parts = [...paying, ...modelPart(changes.singleModelRules, since, skippedLines("fails"))];
  const notRead = unread.length > 0 ? ["**Couldn't check which account pays**", bullets(unread, unread.length)] : [];
  if (parts.length === 0) {
    const context = notRead.join("\n\n");
    return context
      ? { question: "An update couldn't check who pays", context, onlyUnread: true, unread: true }
      : undefined;
  }
  return {
    question: `An update changed ${whatChanged(changes)}`,
    context: [...parts, ...notRead].join("\n\n"),
    ...(paying.length + changes.skipped.length > 0 ? { payers: { billing } } : {}),
    ...(unread.length > 0 ? { unread: true as const } : {}),
  };
}
