/**
 * The card a chat shows when no account could answer, as plain data: its title, a line for each account, the buttons
 * in their order and the line below them. Everything that decides what is offered stands here, so the component only
 * draws. The words passed the read for who pays on 24 Dec 2026 (T-1224).
 *
 * What it holds to:
 * - A way known to add to a bill is never the main button, says so, and isn't shown while another way exists.
 * - A model that can answer now comes before a repair, and a repair before another model.
 * - Nothing runs the message again once the turn may have done something.
 */

import { formatResetPhrase } from "@/lib/modelAvailability";
import {
  accountReason,
  causeReason,
  clock,
  MAY_HAVE_PASSED,
  OWNERS_SETTINGS,
  unnamedAccountReason,
} from "./reasons";
import type { NoAnswer, NoAnswerAccount, NoAnswerChoice, NoAnswerPressed, NoAnswerWay } from "./types";

export type NoAnswerButton = { label: string } & (
  | { kind: "press"; choice: NoAnswerChoice }
  | { kind: "pick-model" }
  | { kind: "link"; to: string }
);

export type NoAnswerDetail = { name: string; lines: string[]; /** Where a suspended account's owner appeals. */ appealUrl?: string };

export type NoAnswerCard = {
  title: string;
  lines: Array<{ name?: string; text: string }>;
  /** The one step the card leads with. Absent where no step deserves the push. */
  main?: NoAnswerButton;
  others: NoAnswerButton[];
  note?: string;
  details: NoAnswerDetail[];
  /** Omit raw attempt rows from Details (e.g. free-trial cards never expose internal route names). */
  hideAttempts?: boolean;
};

const NAMED_ACCOUNTS = 3;
const ANOTHER_MODEL: NoAnswerButton = { kind: "pick-model", label: "Choose another model" };

const accountPage = (a: NoAnswerAccount) => `/admin/accounts?account=${encodeURIComponent(a.profileId ?? "")}`;

function costWords(way: NoAnswerWay): string | undefined {
  if (way.bill !== "bills") return undefined;
  return way.billing === "plan_can_cost_extra" ? "can cost extra" : "bills per use";
}

const withCost = (label: string, way: NoAnswerWay) => {
  const cost = costWords(way);
  return cost ? `${label} (${cost})` : label;
};

/** " at Anthropic", where another provider's account on this card has the same name. */
function atProvider(n: NoAnswer, way: NoAnswerWay): string {
  const twice = n.accounts.some((a) => a.name === way.account && a.provider !== way.provider);
  return twice && way.provider ? ` at ${way.provider}` : "";
}
/** An account without a name of its own comes as "ChatGPT account" or "OpenAI API key", which says what it is already. */
const saysWhatItIs = (name: string) => /\b(account|key)$/i.test(name);
const yours = (name: string) => `your ${name}${saysWhatItIs(name) ? "" : " account"}`;
const yourAccount = (n: NoAnswer, way: NoAnswerWay) => `${yours(way.account)}${atProvider(n, way)}`;

const isAccountOf = (way: NoAnswerWay, a: NoAnswerAccount) =>
  way.profileId && a.profileId ? way.profileId === a.profileId : way.account === a.name && way.provider === a.provider;

const UNANSWERED = "The message that failed stays unanswered.";

/** What to do after a repair. Only the person whose message failed is told to send it again. */
const then = (n: NoAnswer, first: string) =>
  n.ownMessage ? `${first}, ${first.includes(" there") ? "then " : ""}send your message again.` : UNANSWERED;
const notAnswered = (n: NoAnswer) => (n.ownMessage ? "Your message was not answered." : UNANSWERED);

/** The step that repairs one account, with what to do after it. */
function repairOf(n: NoAnswer, a: NoAnswerAccount): { button: NoAnswerButton; note?: string } | undefined {
  if (!a.profileId) return undefined;
  const to = accountPage(a);
  const settings: NoAnswerButton = {
    kind: "link",
    to,
    label: a.name ? `Open ${a.name}'s settings` : "Open the account's settings",
  };
  switch (a.reason) {
    case "sign_in_expired":
      return {
        button: { kind: "link", to, label: a.name ? `Sign in to ${a.name}` : "Sign in again" },
        note: then(n, "After you sign in"),
      };
    case "key_refused":
      return { button: { kind: "link", to, label: "Replace the key" }, note: then(n, "After you replace it") };
    case "router_key_refused":
      return {
        button: { kind: "link", to: "/admin/accounts", label: "Replace the router's key" },
        note: "Until then no account behind this router can answer.",
      };
    case "turned_off":
      return { button: settings, note: "You can turn it on again there." };
    case "not_used_in_arc":
    case "paused_in_router":
      return { button: settings, note: "You can change that there." };
    case "not_for_unattended":
      return {
        button: settings,
        note: "This was unattended work, such as a scheduled job. You can change the setting there.",
      };
    case "not_for_others":
      return { button: settings, note: "You can change the setting there." };
    case "extension_missing":
      // No page installs an extension. The account's window names the one that is missing.
      return {
        button: settings,
        note: a.extensionUnknown ? notAnswered(n) : "Its settings say which extension is missing.",
      };
    default:
      return undefined;
  }
}

function repairOfCause(n: NoAnswer): { button: NoAnswerButton; note?: string; only?: true } | undefined {
  const cause = n.cause;
  const pool = cause?.poolId ? `/admin/accounts?pool=${encodeURIComponent(cause.poolId)}` : "/admin/accounts";
  const accounts: NoAnswerButton = { kind: "link", to: "/admin/accounts", label: "Open Accounts & Pools" };
  const openPool: NoAnswerButton = cause?.poolId ? { kind: "link", to: pool, label: "Open the pool" } : accounts;
  switch (cause?.reason) {
    case "not_in_pool":
      return { button: openPool };
    case "pool_no_chat_account":
      if (cause.poolState === "gone") {
        return { button: accounts, note: "Choose another pool for this chat, its agent or its project.", only: true };
      }
      return {
        button: openPool,
        note: then(n, cause.poolState === "chat_off" ? "You can switch it on there" : "Add an account there"),
        only: true,
      };
    case "pools_unreadable":
      return { button: accounts, note: notAnswered(n), only: true };
    case "nothing_connected":
      return {
        button: { kind: "link", to: "/admin/accounts", label: "Connect an account" },
        note: then(n, "After that"),
        only: true,
      };
    case "all_only_when_picked":
      return { button: { kind: "pick-model", label: "Choose a model" }, note: then(n, "After that"), only: true };
    case "all_off_in_arc":
      return { button: accounts, note: then(n, "After you switch one on"), only: true };
    case "picked_account_removed":
      return { button: ANOTHER_MODEL, note: then(n, "After that"), only: true };
    case "route_account_removed":
      return {
        button: { kind: "link", to: "/admin/routing", label: "Open Routing" },
        note: then(n, "Pick another account there"),
      };
    default:
      return undefined;
  }
}

function titleOf(n: NoAnswer): string {
  const reasons = n.cause ? [n.cause.reason] : n.accounts.map((a) => a.reason);
  if (n.cause?.reason === "nothing_connected") return "No AI account is connected";
  if (n.cause?.reason === "all_only_when_picked") return "No model is picked for this chat";
  if (n.cause?.reason === "all_off_in_arc") return "Every chat account is switched off in Arc";
  if (n.cause?.reason === "pool_no_chat_account") return "No account can answer this chat";
  if (n.cause?.reason === "pools_unreadable") return "No account can answer right now";
  const model = n.model?.name;
  if (n.mayHaveActed) return `${model ?? "The model"} stopped before it finished`;
  if (reasons.every((reason) => reason === "timeout" || reason === "unknown")) return `${model ?? "The model"} didn't answer`;
  if (n.cause?.reason === "model_unknown") return `${model ?? "This model"} can't answer`;
  return model ? `${model} can't answer right now` : "No account can answer right now";
}

/** "The 3 Claude accounts Arc may use for this chat are at their limit. Studio is back first, today at 15:10." */
function sameLimitLine(accounts: NoAnswerAccount[], now: number): string | undefined {
  const product = accounts[0]?.product;
  const same = accounts.every((a) => a.reason === "usage_limit" && a.scope !== "model" && a.product === product);
  if (accounts.length < NAMED_ACCOUNTS || !product || !same) return undefined;
  // "First" is known only when every account's time is.
  const timed = accounts.every((a) => a.resetAt !== undefined && a.resetAt > now);
  const first = timed ? [...accounts].sort((a, b) => a.resetAt! - b.resetAt!)[0] : undefined;
  const back = first?.name ? ` ${first.name} is back first, ${clock(first.resetAt!, now)}.` : "";
  return `The ${accounts.length} ${product} accounts Arc may use for this chat are at their limit.${back}`;
}

function linesOf(n: NoAnswer, now: number): NoAnswerCard["lines"] {
  const cause = n.cause && causeReason(n.cause);
  if (n.accounts.length === 0) return [{ text: cause ?? "Arc doesn't know why." }];
  return [...(cause ? [{ text: cause }] : []), ...accountLinesOf(n, now)];
}

function accountLinesOf(n: NoAnswer, now: number): NoAnswerCard["lines"] {
  const together = sameLimitLine(n.accounts, now);
  if (together) return [{ text: together }];
  const shown = n.accounts.slice(0, NAMED_ACCOUNTS).map((a) =>
    a.name ? { name: a.name, text: accountReason(a, now) } : { text: unnamedAccountReason(a, now) },
  );
  const more = n.accounts.length - shown.length;
  return more > 0
    ? [...shown, { text: `${more} more ${more === 1 ? "account is" : "accounts are"} in Details.` }]
    : shown;
}

/** Arc's own time for an account, which no provider promised. */
function nextTry(reason: string, at: number, now: number): string {
  const when = clock(at, now);
  if (reason === "turned_off") return `Turned off until ${when.replace(/^at /, "")}.`;
  // A restart makes Arc forget the refusal and ask sooner.
  if (reason === "model_not_offered") return `Arc asks again by ${when.replace(/^at /, "")}.`;
  return `Arc tries again ${when}.`;
}

function detailsOf(n: NoAnswer, now: number): NoAnswerDetail[] {
  const details = n.accounts.map((a): NoAnswerDetail => ({
    name: a.name ?? a.product ?? a.provider,
    lines: [
      unnamedAccountReason(a, now),
      ...(a.retryAt !== undefined && a.retryAt > now ? [nextTry(a.reason, a.retryAt, now)] : []),
      ...(n.model ? [n.model.ref] : []),
    ],
    ...(a.appealUrl ? { appealUrl: a.appealUrl } : {}),
  }));
  // Said only where the reader looks for it: elsewhere Arc speaks of extra cost only when it knows of one.
  const doubt = "Arc doesn't know whether this plan charges extra past its limit.";
  for (const way of [n.use, n.paid, n.again]) {
    if (way?.bill !== "may_bill") continue;
    const known = details[n.accounts.findIndex((a) => isAccountOf(way, a))];
    if (known) known.lines.splice(1, 0, doubt);
    else details.push({ name: `${way.account}${atProvider(n, way)}`, lines: [doubt] });
  }
  return details;
}

/** "Sunday at 12:48", "16:30": when the first account is back, by its provider's word. */
function firstBack(n: NoAnswer, now: number): string | undefined {
  const times = n.accounts.map((a) => a.resetAt).filter((at): at is number => at !== undefined && at > now);
  return times.length > 0 ? clock(Math.min(...times), now).replace(/^at /, "") : undefined;
}

/** What a press on "Use" does and who pays for it from then on. */
function noteForUse(n: NoAnswer, way: NoAnswerWay): string {
  const extra =
    way.bill === "plan_credits"
      ? " Past its limit, this plan can use credits you bought."
      : costWords(way) === "can cost extra"
        ? ` ${way.provider ?? "The provider"} can charge extra for it.`
        : "";
  return n.ownMessage
    ? `Your message is answered with ${yourAccount(n, way)}, and this chat stays on ${way.name}.${extra}`
    : `From now on this chat uses ${way.name} on ${yourAccount(n, way)}, also for a contact's messages. ${UNANSWERED}${extra}`;
}

function paidNote(n: NoAnswer, way: NoAnswerWay, now: number): string {
  if (costWords(way) !== "bills per use") return noteForUse(n, way);
  const back = firstBack(n, now);
  const until = `${back ? `, also after ${back},` : ""} until you choose another model.`;
  return `Your message goes to ${yourAccount(n, way)}, which bills per use. This chat then stays on ${saysWhatItIs(way.account) ? "it" : way.account}${until}`;
}

function againNote(n: NoAnswer, way: NoAnswerWay): string {
  const cost = costWords(way);
  const unclear = [n.cause?.reason, ...n.accounts.map((a) => a.reason)].some((r) => r === "timeout" || r === "unknown");
  return `Sends your message again with the same model on ${yourAccount(n, way)}.${cost && unclear ? " The first try may be billed too." : ""}`;
}

function waitNote(n: NoAnswer, now: number): string | undefined {
  // It may pass long before another account is back, and no other account was looked for.
  if ([n.cause?.reason, ...n.accounts.map((a) => a.reason)].some((r) => r && MAY_HAVE_PASSED.has(r))) return undefined;
  const back = firstBack(n, now);
  const wait = back && n.ownMessage ? `Send your message again after ${back}.` : undefined;
  // Arc looks for another account only where it may name one, and a way this page can't offer is still a way.
  const looked = n.accounts.some((a) => a.profileId) && !n.use && !n.paid && !n.again && !n.unnamedWay;
  const nobody = looked ? "Arc found no other account that it may use by itself for this chat right now." : undefined;
  return [nobody, wait].filter(Boolean).join(" ") || undefined;
}

/** When a busy free trial should be back, in the reader's local time ("by Monday at 08:00", "by 16:30", or "later"). */
function trialBackPhrase(at: number | undefined, untilGiven: boolean | undefined, now: number): string {
  if (untilGiven !== true || at === undefined || at <= now) return "later";
  return `by ${formatResetPhrase(at, now).timeText}`;
}

/** `canPress`: the runtime has the call, and the card has an id to name in it. `canConnect`: the view is interactive (not read-only/shared). */
export function noAnswerCard(
  n: NoAnswer,
  options: { canPress: boolean; canConnect?: boolean; now: number },
): NoAnswerCard {
  const { canPress, canConnect = true, now } = options;
  if (n.cause?.reason === "trial_busy") {
    const offerConnect = n.cause.canConnectOwnAi === true && canConnect;
    const resetPassed = n.cause.untilGiven === true && n.cause.resetAt !== undefined && n.cause.resetAt <= now;
    const note = n.mayHaveActed ? "Check what's already done before you try again." : undefined;
    if (resetPassed) {
      return {
        title: "Your free Player One AI was busy",
        lines: [
          {
            text: offerConnect
              ? "It isn't used up, and it should be back by now. Try again, or connect your own AI, which ends your free Player One AI."
              : "It isn't used up, and it should be back by now. Try again.",
          },
        ],
        others: offerConnect ? [{ kind: "link", to: "/admin/accounts", label: "Connect your own AI" }] : [],
        details: [],
        hideAttempts: true,
        ...(note ? { note } : {}),
      };
    }
    const back = trialBackPhrase(n.cause.resetAt, n.cause.untilGiven, now);
    const connectText = offerConnect ? " Or connect your own AI, which ends your free Player One AI." : "";
    return {
      title: "Your free Player One AI is busy right now",
      lines: [
        {
          text: `It isn't used up, and it should be back ${back}. You can wait: this costs none of your credit.${connectText}`,
        },
      ],
      others: offerConnect ? [{ kind: "link", to: "/admin/accounts", label: "Connect your own AI" }] : [],
      details: [],
      hideAttempts: true,
      ...(note ? { note } : {}),
    };
  }
  if (n.cause?.reason === "trial_unknown") {
    const offerConnect = n.cause.canConnectOwnAi === true && canConnect;
    const note = n.mayHaveActed ? "Check what's already done before you try again." : undefined;
    return {
      title: "Your free Player One AI can't answer right now",
      lines: [
        {
          text: offerConnect
            ? "Try again later, or connect your own AI, which ends your free Player One AI."
            : "Try again later.",
        },
      ],
      others: offerConnect ? [{ kind: "link", to: "/admin/accounts", label: "Connect your own AI" }] : [],
      details: [],
      hideAttempts: true,
      ...(note ? { note } : {}),
    };
  }
  if (n.cause?.reason === "trial_ended") {
    const offerConnect = n.cause.canConnectOwnAi === true && canConnect;
    const note = n.mayHaveActed ? "Check what's already done before you try again." : undefined;
    return {
      title: "The free Player One AI has ended",
      lines: [
        {
          text: offerConnect
            ? "It's no longer on this Arc. Choose another model, or connect your own AI."
            : "It's no longer on this Arc. Choose another model.",
        },
      ],
      main: ANOTHER_MODEL,
      others: offerConnect ? [{ kind: "link", to: "/admin/accounts", label: "Connect your own AI" }] : [],
      details: [],
      hideAttempts: true,
      ...(note ? { note } : {}),
    };
  }
  const card = { title: titleOf(n), lines: linesOf(n, now), details: detailsOf(n, now) };
  if (n.mayHaveActed) {
    return { ...card, others: [ANOTHER_MODEL], note: "Check what's already done before you try again." };
  }

  const use = canPress ? n.use : undefined;
  const again = canPress && n.ownMessage ? n.again : undefined;
  // A second try that bills gives way to a model that doesn't.
  if (again && !(costWords(again) && use && !costWords(use))) {
    const button: NoAnswerButton = { kind: "press", choice: "again", label: withCost("Try again", again) };
    return costWords(again)
      ? { ...card, others: [ANOTHER_MODEL, button], note: againNote(n, again) }
      : { ...card, main: button, others: [ANOTHER_MODEL], note: againNote(n, again) };
  }

  const waits = n.accounts.find((a) => (a.reason === "waits_for_billing_answer" || a.reason === "waits_for_answer") && a.profileId);
  const question: NoAnswerButton[] = waits
    ? [{ kind: "link", to: accountPage(waits), label: "Answer the question" }]
    : [];
  const ofCause = repairOfCause(n);
  const faults = n.accounts.filter((a) => !OWNERS_SETTINGS.has(a.reason));
  const toRepair = faults.length > 0 || n.cause ? faults : n.accounts;
  const repair = ofCause ?? toRepair.map((a) => repairOf(n, a)).find((found) => found !== undefined);

  if (use && !costWords(use)) {
    const button: NoAnswerButton = { kind: "press", choice: "use", label: `Use ${use.name}` };
    const rest = [...(repair && repair.button.kind === "link" ? [repair.button] : []), ...question];
    return { ...card, main: button, others: [...rest, ANOTHER_MODEL], note: noteForUse(n, use) };
  }
  if (repair) {
    return {
      ...card,
      main: repair.button,
      others: ofCause?.only ? [] : [...question, ANOTHER_MODEL],
      note: repair.note,
    };
  }
  // The runtime takes this press for the owner's own message only, and refuses "use" for a way that bills.
  const paid = canPress && n.ownMessage ? n.paid : undefined;
  if (paid) {
    const name = costWords(paid) === "bills per use" ? `${paid.account}${atProvider(n, paid)}` : paid.name;
    const button: NoAnswerButton = { kind: "press", choice: "paid", label: withCost(`Use ${name}`, paid) };
    return { ...card, others: [...question, ANOTHER_MODEL, button], note: paidNote(n, paid, now) };
  }
  return { ...card, others: [...question, ANOTHER_MODEL], note: waitNote(n, now) };
}

/** The same card where the chat has no model picker on screen, so that no button does nothing. */
export function withoutPicker(card: NoAnswerCard): NoAnswerCard {
  const others = card.others.filter((button) => button.kind !== "pick-model");
  return card.main?.kind === "pick-model"
    ? { ...card, main: undefined, note: undefined, others }
    : { ...card, others };
}

/** "your Personal account": the account a press chose. */
function pressedAccount(n: NoAnswer, pressed: NoAnswerPressed): string {
  if (!pressed.account) return "another account";
  const way = n[pressed.choice];
  return way?.account === pressed.account ? yourAccount(n, way) : yours(pressed.account);
}

/** The account a press put the chat on, with what it costs: the chat's next message goes there, whatever became of this one. */
export function switchedAccount(n: NoAnswer, pressed: NoAnswerPressed): string {
  const way = n[pressed.choice];
  const cost = way && costWords(way);
  return `${pressedAccount(n, pressed)}${cost ? `, which ${cost}` : ""}`;
}

/** The card once a press was accepted. The answer may still be on its way, so it says where the message went. */
export function pressedCard(n: NoAnswer): { title: string; text?: string } | undefined {
  const { pressed } = n;
  if (!pressed) return undefined;
  if (pressed.notSent && pressed.choice === "again") return { title: "Your message was not sent" };
  const account = pressedAccount(n, pressed);
  const model = n.model?.name ?? "The model";
  if (pressed.choice === "again") {
    return { title: "Your message was sent again", text: `It went to ${model} on ${account}.` };
  }
  return {
    title: pressed.name ? `This chat now uses ${pressed.name}` : "This chat now uses another model",
    // The runtime reads whose message it was from the message itself, and may only have switched the chat.
    text: pressed.notSent
      ? `It was switched to ${switchedAccount(n, pressed)}. Your message was not sent.`
      : pressed.runId
        ? `${model} couldn't answer, so your message went to ${account}.`
        : `It uses ${account}. ${UNANSWERED}`,
  };
}
