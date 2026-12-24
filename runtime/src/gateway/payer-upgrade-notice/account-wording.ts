/** Words of the Inbox entry's part on accounts and models: affected chats, then next-time changes. */

import { ROUTING_PREDICATE_PROVIDERS } from "../../agents/routing/providers.js";
import type { RoutingRule } from "../../config/types.model-routing.js";
import type { ChatAccountChange, SideQuestionChange, SingleModelRule } from "./account-cases.js";
import { bullets, type EntryText, SHOWN } from "./wording.js";

export type AccountChanges = {
  picked: ChatAccountChange[];
  sideQuestions: SideQuestionChange[];
  channelStarts: string[];
  poolStepsIn: string[];
  listOrders: string[];
  restingPools: string[];
  singleModelRules: SingleModelRule[];
};

type AccountName = (profileId: string) => string;

function names(values: string[]): string {
  const all = [...new Set(values)];
  return all.slice(0, SHOWN).join(", ") + (all.length > SHOWN ? ` and ${all.length - SHOWN} more` : "");
}

const READABLE_ID = /^[A-Za-z0-9_.:@-]+$/;

function ruleName(rule: RoutingRule): string {
  const parts = rule.when.map(({ provider, op = "eq", value }) => {
    const is = op === "eq" ? "is" : op === "in" ? "is any of" : "matches";
    return `${ROUTING_PREDICATE_PROVIDERS[provider]?.label ?? provider} ${is} ${[value].flat().join(", ")}`;
  });
  return `**${parts.join(" and ")}** (\`${rule.id}\`)`;
}

function pickedLine(change: ChatAccountChange, account: AccountName): string {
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
  return `Chat **${change.chat}**: since this update, **${account(change.now)}**, the account saved for this chat, ${now} Before, **${account(change.before)}**, the account ${from} names, ${before} To let it pay for everything there, channel messages included, send this in that chat: \`/model ${change.model}${id}\`${stays}.${limit}`;
}

function sideQuestionLine(change: SideQuestionChange, account: AccountName): string {
  const [now, before] = [account(change.now), account(change.before)];
  const nowIs = change.placedNow ? "the account this chat is on" : "the account your routing rule names";
  const beforeIs = change.placedBefore
    ? "the account this chat is on"
    : "the account your routing names when the channel's rule is left out";
  const said =
    `Chat **${change.chat}**: since this update, **${now}**, ${nowIs}, pays for side questions (\`/btw\`) sent on its channel. ` +
    `Before, **${before}**, ${beforeIs}, paid.`;
  if (change.placedBefore) {
    return `${said} To change it, open Admin, **Routing & Models**, remove that model row from the rule and add the model again. New chats the rule covers then start on the account their pool chooses.`;
  }
  return READABLE_ID.test(change.before)
    ? `${said} To let **${before}** pay for them again, send this in that chat on its channel: \`/model ${change.model}@${change.before}\`. The chat then stays on that account, for its messages too, even if your routing names another one later.`
    : said;
}

function nextTimeLines(changes: AccountChanges, account: AccountName): string[] {
  const line = (values: string[], text: (list: string) => string) => (values.length > 0 ? [text(names(values))] : []);
  return [
    ...line(
      changes.channelStarts.map(account),
      (list) =>
        `Where your routing names an account for a channel (${list}), new chats there in that account's pool start on it. Before, they could start on another account of the pool.`,
    ),
    ...line(
      changes.poolStepsIn.map(account),
      (list) =>
        `When an account your routing names (${list}) reaches its limit, the other accounts of its pool answer before the next model. On channels, the next available one in the pool's order goes first (reserved accounts go last).`,
    ),
    ...line(
      changes.listOrders.map((model) => `\`${model}\``),
      (list) => `Where a list names one model on several accounts (${list}), channels ask them in the list's order.`,
    ),
    ...line(
      changes.restingPools,
      (list) =>
        `While an account rests after a short overload, a minute at most, another account of its pool still answers (${list}), and the chat now goes back to its own account afterwards instead of staying on the next one.`,
    ),
  ];
}

function modelPart(rules: SingleModelRule[]): string[] {
  const lines = rules.map(({ rule, model, behindRule, behindPool }) => {
    const before = behindRule
      ? `another model from routing rule ${ruleName(behindRule)}`
      : behindPool
        ? "another model from your pool's routing"
        : "the next model of your general default";
    return `Routing rule ${ruleName(rule)} lists one model, \`${model}\`. Since this update, a message in a chat that follows this rule can end with an error when that model can't answer. Before, ${before} could answer.`;
  });
  const convert = rules.some(({ rule }) => "list" in rule.use)
    ? "choose **convert it to an inline chain** if the rule uses a named list, "
    : "";
  const step = `To keep getting answers, open Admin, **Routing & Models**. Under Advanced Routing rules choose **Edit rule**, ${convert}add a second model and choose **Done**.`;
  return lines.length > 0 ? ["**When a model fails**", bullets(lines), step] : [];
}

const NEXT_TIME_STEP =
  "To take an account off a routing entry, open Admin, **Routing & Models**, remove the row and add the model again. To keep an account from stepping in, open Admin, **Accounts & Pools**, and take it out of the pool or have it used only when you pick it.";

export function accountUpgradeText(
  changes: AccountChanges,
  account: AccountName,
  unread: string[] = [],
): EntryText | undefined {
  const byChat = [
    ...changes.picked.map((change) => pickedLine(change, account)),
    ...changes.sideQuestions.map((change) => sideQuestionLine(change, account)),
  ];
  const nextTime = nextTimeLines(changes, account);
  const paying = [
    ...(byChat.length > 0 ? ["**Another account pays**", bullets(byChat)] : []),
    ...(nextTime.length > 0 ? ["**From the next time it happens**", bullets(nextTime), NEXT_TIME_STEP] : []),
  ];
  const parts = [...paying, ...modelPart(changes.singleModelRules)];
  const changed = paying.length > 0 ? "who pays" : "what happens when a model fails";
  const notRead = unread.length > 0 ? ["**Couldn't check which account pays**", bullets(unread, unread.length)] : [];
  if (parts.length === 0) {
    const context = notRead.join("\n\n");
    return context ? { question: "An update couldn't check who pays", context, onlyUnread: true } : undefined;
  }
  return { question: `An update changed ${changed}`, context: [...parts, ...notRead].join("\n\n") };
}
