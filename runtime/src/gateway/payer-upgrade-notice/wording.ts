/** Words of the Inbox entry telling who pays from another account pool since an update and how to change it. */

import { DEFAULT_ACCOUNT_POOL_ID } from "../../agents/routing/pools-store.js";
import type { HelperChange, OtherProjectHelperChange, PoolChange } from "./pool-changes.js";

export type EntryText = {
  question: string;
  context: string;
  /** What to do about it, said once in an entry of several parts. */
  step?: string;
  /** Nothing changed that could be read; the entry only names what couldn't be. */
  onlyUnread?: true;
  /** Something couldn't be read. */
  unread?: true;
  /** Who can pay after the changes; left out where no other account pays. */
  payers?: Payers;
};

/** The accounts among them that can add to a bill, by id, and coding harnesses' own account lists by name. */
export type Payers = { billing: string[]; ownLists?: string[] };

export type PayerChanges = {
  pools: PoolChange[];
  helpers: HelperChange[];
  since: string;
  unread?: string[];
};

export type PayerNames = {
  agent: (agentId: string) => string;
  project: (projectId: string) => string;
  pool: (poolId: string) => string;
  agentPool: (agentId: string) => string | undefined;
  isPool: (poolId: string) => boolean;
};

export const SHOWN = 5;

/** The day of an update, as the entry writes it: `22 Dec 2026`. */
export function dayText(iso: string): string {
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

export function names(values: string[]): string {
  const all = [...new Set(values)];
  return all.slice(0, SHOWN).join(", ") + (all.length > SHOWN ? ` and ${all.length - SHOWN} more` : "");
}

export function bullets(lines: string[], shown = SHOWN): string {
  const more = lines.length - shown;
  return [...lines.slice(0, shown), ...(more > 0 ? [`and ${more} more`] : [])].map((line) => `- ${line}`).join("\n");
}

function poolLine(change: PoolChange, since: string, say: PayerNames): string {
  const agent = say.agent(change.agentId);
  const own = say.agentPool(change.agentId);
  const all = change.harness ? "coding-harness chats that follow agent or project" : "chats with no pool of their own";
  const which = change.heldByChat ? `coding-harness chats that carry **${say.pool(change.before)}**` : all;
  const named = (id: string) => `${own === id ? `${agent}'s own pool, ` : ""}**${say.pool(id)}**`;
  const [now, before] = [named(change.now), named(change.before)];
  const where = `Agent **${agent}** in project **${say.project(change.projectId)}**: `;
  return change.certain
    ? `${where}since the update on ${since}, ${which} pay from ${now}. Before, they paid from ${before}.`
    : `${where}${which} now pay from ${now}. Before the update of ${since} they may have paid from ${before}.`;
}

function helperLine(change: HelperChange, since: string, say: PayerNames): string {
  const agent = say.agent(change.agentId);
  const helper = change.helperId ? say.agent(change.helperId) : undefined;
  return (
    `New helper chats that **${agent}** starts in project **${say.project(change.projectId)}**, from chats with no ` +
    `pool of their own, as ${helper ? `**${helper}**` : "another agent that has no pool"} pay from ` +
    `${helper ? `${helper}'s own pool, ` : ""}**${say.pool(change.now)}**. Before the update of ${since} ` +
    `they paid from ${agent}'s own pool, **${say.pool(change.before)}**.`
  );
}

export function pickDefault(poolId: string, say: Pick<PayerNames, "pool">): string {
  return poolId === DEFAULT_ACCOUNT_POOL_ID
    ? `Under Default pool, choose **${say.pool(poolId)}** itself in the list, not **Inherit**`
    : `Set Default pool to **${say.pool(poolId)}**`;
}

function stepForAll(change: PoolChange, say: PayerNames): string {
  const agent = say.agent(change.agentId);
  const project = say.project(change.projectId);
  const before = say.pool(change.before);
  const own = say.agentPool(change.agentId);
  const card = `open the project **${project}**, then **Advanced**`;
  if (!say.isPool(change.before)) {
    return `For every chat in **${project}** that follows the project: ${card}. Under Default pool, choose the pool that should pay, then choose **Save pool settings**.`;
  }
  if (change.heldByChat) {
    return `For ${agent}'s coding-harness chats in ${project} that carry **${before}**: ${card}. Under Allowed pools tick **${before}** and **${say.pool(change.now)}**, then choose **Save pool settings**. Every agent in the project may then use **${before}** without asking, and other chats there that carry it or whose agent has it as its own pool pay from it too.`;
  }
  if (own === change.now) {
    return `For ${agent}'s chats in every project: set the agent's account pool, in its **Settings**, to **Inherit**.`;
  }
  if (own === change.before) {
    return `For all of ${agent}'s chats in ${project}: ${card}. Under Allowed pools tick **${before}** and **${say.pool(change.now)}**, then choose **Save pool settings**. Every agent in the project may then use ${before} without asking.`;
  }
  return `For every chat in ${project} that follows the project: ${card}. ${pickDefault(change.before, say)}, then choose **Save pool settings**.`;
}

export function payerUpgradeText(
  { pools, helpers, since, unread = [] }: PayerChanges,
  say: PayerNames,
): EntryText | undefined {
  if (pools.length + helpers.length + unread.length === 0) {
    return undefined;
  }
  const hasOrdinary = pools.some((change) => !change.harness) || helpers.length > 0;
  // A coding-harness chat has no Account pool page.
  const which = pools.some((change) => change.harness) ? "one chat that isn't a coding-harness chat" : "one chat";
  const oneChat = hasOrdinary
    ? [
        `For ${which}: open its Account pool, choose the pool it should pay from, and confirm if asked.` +
          (helpers.length > 0
            ? " Leave **Helpers inherit this pool** on, and the new helpers it starts in its own project pay from it too."
            : ""),
      ]
    : [];
  const steps = new Set([...oneChat, ...pools.slice(0, SHOWN).map((change) => stepForAll(change, say))]);
  const lines = [
    ...pools.map((change) => poolLine(change, since, say)),
    ...helpers.map((change) => helperLine(change, since, say)),
  ];
  const unreadBlock = unread.length > 0 ? `\n\nCouldn't check:\n\n${bullets(unread, unread.length)}` : "";
  if (lines.length === 0) {
    const context = `**Couldn't check who pays**\n\n${bullets(unread, unread.length)}`;
    return { question: "An update couldn't check who pays", context, onlyUnread: true, unread: true };
  }
  const stepsBlock = steps.size > 0 ? `\n\nTo change it:\n\n${bullets([...steps], steps.size)}` : "";
  const context = `**Another pool pays**\n\n${bullets(lines)}${stepsBlock}${unreadBlock}`;
  return { question: "An update changed who pays", context, ...(unread.length > 0 ? { unread: true as const } : {}) };
}

function passedOnText(change: OtherProjectHelperChange, say: PayerNames): string {
  const before = say.pool(change.before);
  if (change.passedOnBy === "choice") {
    return `a chat that has **${before}** by your choice (picked for it, or for a chat above it) and passes it on to helpers`;
  }
  if (change.passedOnBy === "carried") {
    return `a chat that carries **${before}** and passes it on to helpers`;
  }
  const starter = change.starterId ? say.agent(change.starterId) : undefined;
  return starter
    ? `a chat of **${starter}** that passes on ${starter}'s own pool`
    : "a chat with no other pool to pass on";
}

function otherProjectLine(change: OtherProjectHelperChange, since: string, say: PayerNames): string {
  const agent = say.agent(change.agentId);
  return (
    `New ${change.harness ? "coding-harness " : ""}helper chats of **${agent}** in project **${say.project(change.projectId)}**, ` +
    `started from another project by ${passedOnText(change, say)}: since the update on ${since}, they pay from ` +
    `${change.ownPool ? `${agent}'s own pool, ` : ""}**${say.pool(change.now)}**. Before, they paid from **${say.pool(change.before)}**.`
  );
}

function otherProjectStep(change: OtherProjectHelperChange, say: PayerNames): string {
  const agent = say.agent(change.agentId);
  const project = say.project(change.projectId);
  const before = say.pool(change.before);
  const card = `open the project **${project}**, then **Advanced**`;
  const whose = `For ${agent}'s ${change.harness ? "coding-harness " : ""}helpers in ${project}`;
  if (change.ownPool) {
    const hasPools = change.projectHasList || change.projectDefault !== undefined;
    // The first pool ticked makes a list, which leaves out a default that isn't ticked too.
    const kept = !change.projectHasList && change.projectDefault ? ` and **${say.pool(change.projectDefault)}**` : "";
    const tick =
      hasPools && !change.projectAllowsBefore
        ? ` Then ${card}. Under Allowed pools tick **${before}**${kept}, then choose **Save pool settings**. Every agent there may then use **${before}** without asking, and chats there that carry it, or whose agent has it as its own pool, pay from it too.`
        : "";
    return `${whose}: set the agent's account pool, in its **Settings**, to **${before}**.${tick} ${agent}'s other chats that follow the agent then pay from it too, in projects that allow it or have no pool settings; elsewhere they use the project's pool.`;
  }
  const others = change.projectHasList
    ? ""
    : ` Only **${before}** is then allowed there, so agents and chats that have another pool as their own, or carry one you didn't pick, pay from it too.`;
  return `${whose}: ${card}. ${pickDefault(change.before, say)}, then choose **Save pool settings**. Every chat there that follows the project then pays from it too.${others}`;
}

/** The part on helpers started from a chat in another project. */
export function otherProjectHelpersText(
  changes: OtherProjectHelperChange[],
  since: string,
  unread: string[],
  say: PayerNames,
): EntryText | undefined {
  const notRead = unread.length > 0 ? ["**Couldn't check helpers' pools**", bullets(unread, unread.length)] : [];
  if (changes.length === 0) {
    const context = notRead.join("\n\n");
    return context
      ? { question: "An update couldn't check who pays", context, onlyUnread: true, unread: true }
      : undefined;
  }
  const oneHelper =
    "For one helper chat that isn't a coding-harness chat: open its Account pool, choose the pool it should pay from, and confirm if asked.";
  const steps = [
    ...(changes.some((change) => !change.harness) ? [oneHelper] : []),
    ...new Set(changes.slice(0, SHOWN).map((change) => otherProjectStep(change, say))),
  ];
  const context = [
    "**Helpers started from another project**",
    bullets(changes.map((change) => otherProjectLine(change, since, say))),
    "To change it:",
    bullets(steps, steps.length),
    ...notRead,
  ].join("\n\n");
  return { question: "An update changed who pays", context, ...(unread.length > 0 ? { unread: true as const } : {}) };
}
