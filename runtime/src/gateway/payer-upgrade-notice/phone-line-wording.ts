/** Words of the entry's part on the voice-call plugin's phone line. */

import { DEFAULT_ACCOUNT_POOL_ID } from "../../agents/routing/pools-store.js";
import { DEFAULT_PROJECT_ID } from "../../projects/pool-read.js";
import type { PhoneLineProject } from "../../voice/phone-line-project.js";
import type { CallHelperChange } from "./phone-line-helpers.js";
import { bullets, type EntryText, type PayerNames, type Payers, pickDefault, SHOWN } from "./wording.js";

/** What changed for the line's calls in one project, which pays from `poolId`. */
export type LineChange = {
  project: PhoneLineProject;
  poolId: string;
  /** Calls the line takes, and conversations it dials, have their chat there. */
  callers: boolean;
  dialled: boolean;
  helpers: CallHelperChange[];
};

type Names = Pick<PayerNames, "pool" | "agent">;

/** The calls themselves, or their listening and speech on a line that names a pool, were paid by the Default Pool. */
const callsChanged = (change: LineChange) => change.poolId !== DEFAULT_ACCOUNT_POOL_ID;

function callsLine(change: LineChange, line: string, since: string, say: Names): string {
  const { project, callers, dialled } = change;
  const newCallers = project.id === DEFAULT_PROJECT_ID ? ", new callers included" : "";
  const which = [
    ...(callers ? [`calls from people whose chat is in project **${project.name}**${newCallers}`] : []),
    ...(dialled ? [`conversations it dials${callers ? "" : ` (their chat is in project **${project.name}**)`}`] : []),
  ].join(", and ");
  return (
    `Phone line **${line}**, ${which}: since the update on ${since}, replies, listening and speech pay from ` +
    `**${say.pool(change.poolId)}**. Before, they paid from **${say.pool(DEFAULT_ACCOUNT_POOL_ID)}**.`
  );
}

function namedPoolLine(poolId: string, line: string, since: string, say: Names): string {
  return (
    `Phone line **${line}** names **${say.pool(poolId)}** as its pool: since the update on ${since}, listening and ` +
    `speech pay from it too, as replies do. Before, they paid from **${say.pool(DEFAULT_ACCOUNT_POOL_ID)}**.`
  );
}

/** A line whose named pool doesn't exist: nobody pays for its calls now, since none is held. */
export function missingPoolText(
  line: { number: string; takesCalls: boolean; poolId: string },
  since: string,
  say: Names,
): EntryText {
  const callers = line.takesCalls ? "callers are told to try again later, " : "";
  const context = [
    "**The phone line's pool doesn't exist**",
    `- Phone line **${line.number}** names \`${line.poolId}\` as its pool, and there is no such pool. Since the update on ${since}, ${callers}no conversation is dialled, and you get a notice. Before, its calls were answered on **${say.pool(DEFAULT_ACCOUNT_POOL_ID)}**.`,
    `To change it, name a pool that exists as \`responsePoolId\` in the voice-call plugin's config, or take \`responsePoolId\` out: each call then pays from the pool of the project its chat is in, or from **${say.pool(DEFAULT_ACCOUNT_POOL_ID)}** if that project has none.`,
  ].join("\n\n");
  return { question: "An update stopped conversations on a phone line", context };
}

function helpersLine(helper: CallHelperChange, change: LineChange, line: string, since: string, say: Names): string {
  const before = `**${say.pool(helper.before)}**`;
  const agent = helper.agentId ? say.agent(helper.agentId) : "";
  // A chat that passes its own pool on has a line of its own, or none where that pool pays now too. One whose pool is kept
  // from helpers, or set aside by the project, has a pool but passes none on.
  const started = "started during a call from a chat that passes on no pool of its own";
  const which = {
    chat: `helper chats started during a call whose chat has ${before} as its own pool`,
    "callers-agent": `helper chats ${started}${helper.reports ? ", and the turns their reports start in a chat with no pool of its own," : ""}`,
    "helpers-agent": `helper chats of **${agent}** ${started}${helper.reports ? ", and the turns that helpers' reports start in a chat with no pool of its own," : ""}`,
    "agents-without-pool": `helper chats of agents with no pool of their own, ${started},`,
    project: `helper chats that followed the project, started during a call${helper.reports ? ", and the turns their reports start in a chat with no pool of its own," : ""}`,
  }[helper.by];
  return (
    `Phone line **${line}**, project **${change.project.name}**: since the update on ${since}, ${which} pay from ` +
    `**${say.pool(change.poolId)}**. Before, they paid from ${agent ? `${agent}'s own pool, ` : ""}${before}.`
  );
}

function projectStep({ project }: LineChange, say: Names): string {
  return `For everything in **${project.name}** that follows the project: open the project **${project.name}**, then **Advanced**. ${pickDefault(DEFAULT_ACCOUNT_POOL_ID, say)}, then choose **Save pool settings**. Every chat there that follows the project then pays from **${say.pool(DEFAULT_ACCOUNT_POOL_ID)}** too.`;
}

/** `since`: the day of the update. `payers`: what can add to a bill in the pools the line's calls pay from now. */
export function phoneLineText(
  changes: LineChange[],
  unread: string[],
  { number: line, poolId: named }: { number: string; poolId?: string },
  since: string,
  payers: Payers,
  say: Names,
): EntryText | undefined {
  const notChecked = named
    ? "**Couldn't check which pool paid for calls' helpers**"
    : "**Couldn't check the phone line's pool**";
  const notRead = unread.length > 0 ? [notChecked, bullets(unread, unread.length)] : [];
  if (changes.length === 0) {
    const context = notRead.join("\n\n");
    return context
      ? { question: "An update couldn't check who pays", context, onlyUnread: true, unread: true }
      : undefined;
  }
  const moved = changes.filter(callsChanged);
  const lines = [
    ...(named
      ? moved.slice(0, 1).map(({ poolId }) => namedPoolLine(poolId, line, since, say))
      : moved.map((change) => callsLine(change, line, since, say))),
    ...changes.flatMap((change) => change.helpers.map((helper) => helpersLine(helper, change, line, since, say))),
  ];
  const steps = [
    `For all of this line's calls: name the pool that should pay as \`responsePoolId\` in the voice-call plugin's config (\`${DEFAULT_ACCOUNT_POOL_ID}\` is **${say.pool(DEFAULT_ACCOUNT_POOL_ID)}**). It then pays for the calls and the helpers they start, whatever the project.`,
    ...(named ? [] : moved.slice(0, SHOWN).map((change) => projectStep(change, say))),
  ];
  const context = [
    named ? "**The phone line's own pool pays for more**" : "**The phone line pays from its project's pool**",
    bullets(lines),
    ...(moved.length > 0
      ? [
          "If that pool can't listen, answer and speak on calls, callers are told to try again later, no conversation is dialled, and you get a notice.",
        ]
      : []),
    "To change it:",
    bullets(steps, steps.length),
    ...notRead,
  ].join("\n\n");
  return {
    question: "An update changed who pays",
    context,
    payers,
    ...(unread.length > 0 ? { unread: true as const } : {}),
  };
}
