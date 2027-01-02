// What the card says and offers when no account could answer (T-1224). The words passed a read for who pays; this
// holds what they promise: who answers, who pays, and that nothing runs a message twice.

import { describe, expect, it } from "vitest";
import { cardActionSession } from "@/components/assistant-ui/thread/contexts";
import { noAnswerCard, pressedCard, withoutPicker } from "@/lib/no-answer/card";
import { canPressAgain, withNotSent } from "@/lib/no-answer/not-sent";
import { parseNoAnswer, parsePressed } from "@/lib/no-answer/parse";
import type { NoAnswer, NoAnswerAccount, NoAnswerWay } from "@/lib/no-answer/types";

const NOW = new Date(2026, 11, 24, 11, 27).getTime();
const SUNDAY = new Date(2026, 11, 27, 12, 48).getTime();
const at = (hours: number, minutes: number) => new Date(2026, 11, 24, hours, minutes).getTime();
const clock = (time: number) => new Date(time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

const account = (over: Partial<NoAnswerAccount> = {}): NoAnswerAccount => ({
  name: "Work",
  provider: "OpenAI",
  product: "ChatGPT",
  profileId: "openai-codex:work",
  reason: "usage_limit",
  limit: "weekly",
  scope: "account",
  resetAt: SUNDAY,
  ...over,
});
const personal = account({
  name: "Personal",
  profileId: "openai-codex:personal",
  reason: "model_not_offered",
  limit: undefined,
  resetAt: undefined,
  retryAt: at(23, 0),
});
const way = (over: Partial<NoAnswerWay> = {}): NoAnswerWay => ({
  name: "Sample Two",
  account: "Personal",
  provider: "OpenAI",
  bill: "cannot_bill",
  billing: "in_your_plan",
  ...over,
});
const key = way({ name: "Sample One", account: "Spare", bill: "bills", billing: "pay_per_use" });
const failed = (over: Partial<NoAnswer> = {}): NoAnswer => ({
  model: { ref: "openai-codex/sample-1", name: "Sample One" },
  accounts: [account()],
  mayHaveActed: false,
  ownMessage: true,
  ...over,
});
const card = (over: Partial<NoAnswer> = {}, canPress = true) => noAnswerCard(failed(over), { canPress, now: NOW });
const labels = (over: Partial<NoAnswer> = {}, canPress = true) => {
  const { main, others } = card(over, canPress);
  return { main: main?.label, others: others.map((button) => button.label) };
};

describe("the card of a turn no account could answer", () => {
  it("names each account's own reason, and leads with a model that can answer", () => {
    const drawn = card({ accounts: [account(), personal], use: way() });

    expect(drawn.title).toBe("Sample One can't answer right now");
    expect(drawn.lines).toEqual([
      { name: "Work", text: `weekly limit reached, back Sunday at ${clock(SUNDAY)}.` },
      { name: "Personal", text: "OpenAI doesn't offer this model on this account." },
    ]);
    expect(drawn.main).toEqual({ kind: "press", choice: "use", label: "Use Sample Two" });
    expect(drawn.others).toEqual([{ kind: "pick-model", label: "Choose another model" }]);
    expect(drawn.note).toBe("Your message is answered with your Personal account, and this chat stays on Sample Two.");
  });

  it("calls a time a return only when the provider gave it; Arc's own next try stands in Details", () => {
    const drawn = card({
      accounts: [account({ reason: "limited_no_time", limit: undefined, resetAt: undefined, retryAt: at(12, 5) })],
    });

    expect(drawn.lines[0]?.text).toBe("OpenAI is limiting this account and didn't say until when.");
    expect(drawn.details[0]?.lines).toContain(`Arc tries again at ${clock(at(12, 5))}.`);
    expect(card({ accounts: [account({ resetAt: NOW - 1 })] }).lines[0]?.text).toBe("weekly limit reached.");
  });

  it("says 'you' only where the record says that the person set it", () => {
    const off = (setByOwner?: true) => card({ accounts: [account({ reason: "turned_off", setByOwner })] }).lines[0]?.text;

    expect(off(true)).toBe("you turned this account off.");
    expect(off()).toBe("this account is turned off.");
  });

  it("puts a repair second when a model can answer, and first when none can", () => {
    const accounts = [account({ reason: "sign_in_expired", resetAt: undefined })];

    expect(labels({ accounts, use: way() })).toEqual({
      main: "Use Sample Two",
      others: ["Sign in to Work", "Choose another model"],
    });
    expect(labels({ accounts })).toEqual({ main: "Sign in to Work", others: ["Choose another model"] });
  });

  it.each([
    { bill: "pay_per_use" as const, label: "Use Spare (bills per use)", says: "which bills per use" },
    { bill: "plan_can_cost_extra" as const, label: "Use Sample One (can cost extra)", says: "can charge extra for it" },
  ])("never leads with a way that adds to a bill, and says so: $bill", ({ bill, label, says }) => {
    const paid = { ...key, billing: bill };

    expect(labels({ paid })).toEqual({ main: undefined, others: ["Choose another model", label] });
    expect(card({ paid }).note).toContain(says);
    // The runtime refuses "use" for a way that bills, and "paid" for somebody else's message: neither is offered.
    expect(labels({ use: paid })).toEqual({ main: undefined, others: ["Choose another model"] });
    expect(labels({ paid, ownMessage: false })).toEqual({ main: undefined, others: ["Choose another model"] });
  });

  it("says that a chat stays on the key that bills, also after the reset", () => {
    expect(card({ paid: key }).note).toBe(
      `Your message goes to your Spare account, which bills per use. This chat then stays on Spare, also after Sunday at ${clock(SUNDAY)}, until you choose another model.`,
    );
  });

  it("tells of bought credits below the button, and of a doubt in Details only", () => {
    expect(card({ use: way({ bill: "plan_credits" }) }).note).toContain(
      "Past its limit, this plan can use credits you bought.",
    );
    const doubtful = card({ accounts: [account(), personal], use: way({ bill: "may_bill" }) });
    const doubt = "Arc doesn't know whether this plan charges extra past its limit.";
    expect(doubtful.main?.label).toBe("Use Sample Two");
    expect(doubtful.note).not.toContain("extra");
    expect(doubtful.details.find((detail) => detail.name === "Personal")?.lines).toContain(doubt);
  });

  it.each([
    { reason: "timeout", twice: true },
    { reason: "router_unreachable", twice: false },
  ])("names the account of Try again, and that the first try may be billed too: $reason", ({ reason, twice }) => {
    const accounts = [account({ reason, resetAt: undefined })];

    expect(labels({ accounts, again: way({ account: "Work" }) })).toEqual({
      main: "Try again",
      others: ["Choose another model"],
    });
    const billed = card({ accounts, again: key });
    expect(billed.main).toBeUndefined();
    expect(billed.others.at(-1)?.label).toBe("Try again (bills per use)");
    expect(billed.note).toContain("on your Spare account.");
    expect(billed.note?.includes("The first try may be billed too.")).toBe(twice);
  });

  it("drops a second try that bills when a model that doesn't can answer", () => {
    const accounts = [account({ reason: "timeout", resetAt: undefined })];

    expect(labels({ accounts, again: key, use: way() })).toEqual({
      main: "Use Sample Two",
      others: ["Choose another model"],
    });
  });

  it("leads with the repair when the suggested way bills", () => {
    const accounts = [account({ reason: "sign_in_expired", resetAt: undefined })];
    expect(labels({ accounts, use: key })).toEqual({ main: "Sign in to Work", others: ["Choose another model"] });
  });

  it("tells two accounts of one name apart, on the card and in Details", () => {
    const claude = way({ account: "Work", provider: "Anthropic", profileId: "anthropic:work", bill: "may_bill" });
    const drawn = card({ use: claude });

    expect(drawn.note).toContain("with your Work account at Anthropic,");
    expect(drawn.details.map((detail) => detail.name)).toEqual(["Work", "Work at Anthropic"]);
    expect(drawn.details[0]?.lines.join(" ")).not.toContain("charges extra");
    expect(card({ paid: { ...key, account: "Work", provider: "Anthropic" } }).others.at(-1)?.label).toBe(
      "Use Work at Anthropic (bills per use)",
    );
  });

  it.each([
    ["too_many_requests", "too many requests at once on the router's key."],
    ["waits_for_answer", "Arc waits for your answer before it uses this account."],
  ])("claims no more than the code says: %s", (reason, text) => {
    expect(card({ accounts: [account({ reason, resetAt: undefined })] }).lines[0]?.text).toBe(text);
  });

  it("doesn't rule out a limit when no single account is known to be the reason", () => {
    const line = card({ accounts: [], cause: { reason: "overloaded", provider: "OpenAI" } }).lines[0]?.text;
    expect(line).toBe("OpenAI couldn't take the message right now.");
  });

  it("reads well with an account that has no name of its own", () => {
    expect(card({ use: way({ account: "ChatGPT account" }) }).note).toContain("answered with your ChatGPT account, and");
    expect(card({ paid: { ...key, account: "OpenAI API key" } }).note).toMatch(
      /^Your message goes to your OpenAI API key, which bills per use\. This chat then stays on it,/,
    );
  });

  it("says what no account is the reason for, before the accounts that come with it", () => {
    const busy = { cause: { reason: "overloaded", provider: "OpenAI" }, accounts: [account({ name: "Personal" })] };
    const drawn = card({ ...busy, again: way({ account: "Work" }) });

    expect(drawn.lines.map((line) => line.name ?? line.text)).toEqual([
      "OpenAI couldn't take the message right now.",
      "Personal",
    ]);
    expect(drawn.main?.label).toBe("Try again");
    // Personal's reset is no reason to wait, and no other account was looked for.
    expect(card(busy).note).toBeUndefined();
    const three = ["A", "B", "C"].map((name) => account({ name }));
    expect(card({ ...busy, accounts: three }).lines).toHaveLength(2);
  });

  it("doesn't lead with an account the person switched off when another one has a real fault", () => {
    const off = account({ name: "Old laptop", profileId: "old", reason: "turned_off", resetAt: undefined });

    expect(labels({ accounts: [account(), off] })).toEqual({ main: undefined, others: ["Choose another model"] });
    expect(card({ accounts: [account(), off] }).note).toContain("Send your message again after Sunday");
    expect(labels({ accounts: [account(), off], paid: key }).others).toContain("Use Spare (bills per use)");
    expect(labels({ accounts: [off] }).main).toBe("Open Old laptop's settings");
  });

  it("offers nothing that runs the message again once the turn may have done something", () => {
    const drawn = card({ mayHaveActed: true, use: way(), paid: key, again: way() });

    expect(drawn.title).toBe("Sample One stopped before it finished");
    expect([drawn.main, ...drawn.others].filter((button) => button?.kind === "press")).toEqual([]);
    expect(drawn.note).toBe("Check what's already done before you try again.");
  });

  it("answers nobody else's message: the press switches the chat, and says that the message stays unanswered", () => {
    const drawn = card({ ownMessage: false, use: way(), again: undefined });

    expect(drawn.main?.label).toBe("Use Sample Two");
    expect(drawn.note).toContain("The message that failed stays unanswered.");
    expect(drawn.note).not.toContain("Your message");
    expect(labels({ ownMessage: false, again: way({ account: "Work" }) }).main).toBeUndefined();
  });

  it("offers no press without the runtime's call, and doesn't claim that nobody could answer", () => {
    const drawn = card({ use: way() }, false);

    expect([drawn.main, ...drawn.others].some((button) => button?.kind === "press")).toBe(false);
    expect(drawn.note).toBe(`Send your message again after Sunday at ${clock(SUNDAY)}.`);
    expect(card().note).toContain("Arc found no other account that it may use by itself for this chat right now.");
  });

  it("names three accounts, and one line when they all share a limit", () => {
    const five = ["A", "B", "C", "D", "E"].map((name) => ({ ...personal, name }));
    expect(card({ accounts: five }).lines.map((line) => line.name ?? line.text)).toEqual([
      "A",
      "B",
      "C",
      "2 more accounts are in Details.",
    ]);

    const same = [account(), account({ name: "Studio", resetAt: at(15, 10) }), account({ name: "Third" })];
    expect(card({ accounts: same }).lines).toEqual([
      {
        text: `The 3 ChatGPT accounts Arc may use for this chat are at their limit. Studio is back first, at ${clock(at(15, 10))}.`,
      },
    ]);
  });

  it.each([
    ["nothing_connected", "No AI account is connected", "Connect an account"],
    ["all_only_when_picked", "No model is picked for this chat", "Choose a model"],
    ["all_off_in_arc", "Every chat account is switched off in Arc", "Open Accounts & Pools"],
    ["pools_unreadable", "No account can answer right now", "Open Accounts & Pools"],
    ["picked_account_removed", "Sample One can't answer right now", "Choose another model"],
    ["route_account_removed", "Sample One can't answer right now", "Open Routing"],
  ])("says what stands in the way when no account is at fault: %s", (reason, title, main) => {
    const drawn = card({ accounts: [], cause: { reason } });
    expect(drawn.title).toBe(title);
    expect(drawn.main?.label).toBe(main);
    expect(drawn.lines[0]?.text).not.toBe("Arc doesn't know why.");
  });

  it("leads to Accounts & Pools, not to a model, when every account is off in Arc", () => {
    const drawn = card({ accounts: [], cause: { reason: "all_off_in_arc" } });
    expect(drawn.lines).toEqual([{ text: "Arc can't answer you until one is switched on." }]);
    expect(drawn.main).toEqual({ kind: "link", to: "/admin/accounts", label: "Open Accounts & Pools" });
    expect(drawn.others).toEqual([]);
    expect(drawn.note).toBe("After you switch one on, send your message again.");
    expect(card({ accounts: [], cause: { reason: "all_only_when_picked" } }).main?.label).toBe("Choose a model");
  });

  it("opens the pool only when there is one", () => {
    const pool = (poolState?: "chat_off" | "gone") =>
      card({ accounts: [], cause: { reason: "pool_no_chat_account", pool: "Shop", poolId: "shop", poolState } });

    expect(pool().main).toEqual({ kind: "link", to: "/admin/accounts?pool=shop", label: "Open the pool" });
    expect(pool("chat_off").lines[0]?.text).toBe("Chat is switched off in the account pool Shop.");
    expect(pool("gone").main).toEqual({ kind: "link", to: "/admin/accounts", label: "Open Accounts & Pools" });
  });

  it("says who is back first only when every account's time is known", () => {
    const same = [account(), account({ name: "Studio", resetAt: at(15, 10) }), account({ name: "Third", resetAt: undefined })];
    expect(card({ accounts: same }).lines).toEqual([
      { text: "The 3 ChatGPT accounts Arc may use for this chat are at their limit." },
    ]);
  });

  it.each([
    ["provider_off", "OpenAI is switched off in Arc."],
    ["model_off", "This model is switched off in Arc."],
  ])("doesn't say who switched it off, which no record knows: %s", (reason, text) => {
    expect(card({ accounts: [], cause: { reason, provider: "OpenAI" } }).lines[0]?.text).toBe(text);
  });

  it("gives a code it doesn't know a neutral line, not a blank one", () => {
    expect(card({ accounts: [account({ reason: "something_new" })] }).lines).toEqual([
      { name: "Work", text: "couldn't answer." },
    ]);
  });

  it("says after the press where the message went, not that it was answered", () => {
    expect(pressedCard(failed({ pressed: { choice: "use", name: "Sample Two", account: "Personal", runId: "r" } }))).toEqual({
      title: "This chat now uses Sample Two",
      text: "Sample One couldn't answer, so your message went to your Personal account.",
    });
    // Only switched: the runtime found that the message was somebody else's.
    expect(pressedCard(failed({ pressed: { choice: "use", name: "Sample Two", account: "Personal" } }))?.text).toBe(
      "It uses your Personal account. The message that failed stays unanswered.",
    );
    expect(pressedCard(failed())).toBeUndefined();
  });

  it("says that nothing was sent where the runtime is certain, and never without its word", () => {
    const use = { choice: "use", name: "Sample Two", account: "Personal", runId: "r" } as const;
    expect(pressedCard(failed({ pressed: { ...use, notSent: "closed" } }))).toEqual({
      title: "This chat now uses Sample Two",
      text: "It was switched to your Personal account. Your message was not sent.",
    });
    expect(pressedCard(failed({ pressed: { choice: "again", account: "Work", runId: "r", notSent: "closed" } }))).toEqual({
      title: "Your message was not sent",
    });
    expect(parsePressed({ ...use, notSent: "open" })?.notSent).toBe("open");
    expect(parsePressed({ ...use, notSent: "maybe" })).toEqual(use);
    expect(parsePressed(use)).toEqual(use);
  });

  it("says after a press that sent nothing which account the chat was switched to, and that it bills", () => {
    const returned = (over: Partial<NoAnswer>) => withNotSent(card(over), failed(over)).lines.at(-1)?.text;
    const use = { choice: "use", name: "Sample Two", account: "Personal", runId: "r", notSent: "open" } as const;
    const paid = { choice: "paid", name: "Sample One", account: "Spare", runId: "r", notSent: "open" } as const;
    const extra = way({ bill: "bills", billing: "plan_can_cost_extra" });

    expect(returned({ use: way(), pressed: use })).toBe(
      "This chat was switched to Sample Two on your Personal account. Your message was not sent. You can try again.",
    );
    expect(returned({ paid: key, pressed: paid })).toBe(
      "This chat was switched to Sample One on your Spare account, which bills per use. Your message was not sent. You can try again.",
    );
    expect(returned({ paid: extra, pressed: { ...use, choice: "paid" } })).toContain("your Personal account, which can cost extra. Your");
    expect(pressedCard(failed({ paid: key, pressed: { ...paid, notSent: "closed" } }))?.text).toBe(
      "It was switched to your Spare account, which bills per use. Your message was not sent.",
    );
    // "Try again" keeps the chat's model.
    expect(returned({ again: way(), pressed: { ...use, choice: "again" } })).toBe("Your message was not sent. You can try again.");
  });

  it("can be pressed again only while the message still waits", () => {
    expect(canPressAgain({ choice: "use", notSent: "open" }, true)).toBe(true);
    expect(canPressAgain({ choice: "use", notSent: "open" }, false)).toBe(false);
    expect(canPressAgain({ choice: "use", notSent: "closed" }, true)).toBe(false);
    expect(canPressAgain({ choice: "use" }, true)).toBe(false);
  });

  it("says 'try again' only beside a button that sends the message", () => {
    const last = (over: Partial<NoAnswer>, canPress = true) => withNotSent(card(over, canPress), failed(over)).lines.at(-1)?.text;
    expect(last({ use: way() })).toBe("Your message was not sent. You can try again.");
    expect(last({ use: way() }, false)).toBe("Your message was not sent.");
    expect(last({})).toBe("Your message was not sent.");
    expect(last({ use: way(), ownMessage: false })).toBe("Your message was not sent.");
  });
});

describe("the chat a card may act in", () => {
  const chat = { sessionKey: "agent:main:chat", readOnly: false, hideModelControls: false, damaged: false };

  it("is the open chat, and none where a button would do nothing", () => {
    expect(cardActionSession(chat)).toBe("agent:main:chat");
    expect(cardActionSession({ ...chat, readOnly: true })).toBeNull();
    expect(cardActionSession({ ...chat, hideModelControls: true })).toBeNull();
    expect(cardActionSession({ ...chat, damaged: true })).toBeNull();
    expect(cardActionSession({ ...chat, sessionKey: "" })).toBeNull();
  });
});

describe("reading the runtime's facts", () => {
  const wire = { accounts: [account()], mayHaveActed: false, ownMessage: true };

  it("takes what isn't said as the careful answer", () => {
    expect(parseNoAnswer({ accounts: [account()] })).toMatchObject({ mayHaveActed: true, ownMessage: false });
    expect(parseNoAnswer({ ...wire, use: { name: "Sample Two", account: "Personal" } })?.use?.bill).toBe("bills");
  });

  it("offers no way that can't say who pays", () => {
    expect(parseNoAnswer({ ...wire, use: { name: "Sample Two" }, paid: { account: "Spare" } })).not.toHaveProperty("use");
    const nameless = parseNoAnswer({ ...wire, paid: { name: "Sample One" } });
    expect(nameless).not.toHaveProperty("paid");
    // There was one, so the card doesn't say that none was found.
    expect(noAnswerCard(nameless!, { canPress: true, now: NOW }).note).not.toContain("found no other account");
  });

  it("is absent without a reason to show", () => {
    expect(parseNoAnswer(undefined)).toBeUndefined();
    expect(parseNoAnswer({ accounts: [], mayHaveActed: false })).toBeUndefined();
    expect(parseNoAnswer({ accounts: "none" })).toBeUndefined();
  });

  it("parses trial cause fields strictly and drops unverified values", () => {
    const parsed = parseNoAnswer({
      accounts: [],
      cause: { reason: "trial_busy", resetAt: SUNDAY, untilGiven: true, canConnectOwnAi: true },
      mayHaveActed: false,
      ownMessage: true,
    });
    expect(parsed?.cause).toEqual({
      reason: "trial_busy",
      resetAt: SUNDAY,
      untilGiven: true,
      canConnectOwnAi: true,
    });

    const unverified = parseNoAnswer({
      accounts: [],
      cause: { reason: "trial_busy", resetAt: SUNDAY, untilGiven: "yes", canConnectOwnAi: "yes" },
      mayHaveActed: false,
      ownMessage: true,
    });
    expect(unverified?.cause).toEqual({ reason: "trial_busy", resetAt: SUNDAY });
  });
});

describe("the free-trial busy and can't-tell cards", () => {
  it("shows the busy card with 'by' only when untilGiven is true, with one quiet Connect your own AI button", () => {
    const withTime = card({
      model: undefined,
      accounts: [],
      cause: { reason: "trial_busy", resetAt: SUNDAY, untilGiven: true, canConnectOwnAi: true },
    });
    expect(withTime.title).toBe("Your free Player One AI is busy right now");
    expect(withTime.lines).toEqual([
      {
        text: `It isn't used up, and it should be back by Sunday at ${clock(SUNDAY)}. You can wait: this costs none of your credit. Or connect your own AI, which ends your free Player One AI.`,
      },
    ]);
    expect(withTime.main).toBeUndefined();
    expect(withTime.others).toEqual([{ kind: "link", to: "/admin/accounts", label: "Connect your own AI" }]);
    expect(withTime.details).toEqual([]);
    expect(withTime.hideAttempts).toBe(true);

    // Without untilGiven, never claims a reset clock even if resetAt is present.
    const withoutGiven = card({
      model: undefined,
      accounts: [],
      cause: { reason: "trial_busy", resetAt: SUNDAY, canConnectOwnAi: true },
    });
    expect(withoutGiven.lines[0]?.text).toBe(
      "It isn't used up, and it should be back later. You can wait: this costs none of your credit. Or connect your own AI, which ends your free Player One AI.",
    );
  });

  it("shows the can't-tell card when Arc cannot prove why the free trial failed", () => {
    const cantTell = card({
      model: undefined,
      accounts: [],
      cause: { reason: "trial_unknown", canConnectOwnAi: true },
    });
    expect(cantTell.title).toBe("Your free Player One AI can't answer right now");
    expect(cantTell.lines).toEqual([
      { text: "Try again later, or connect your own AI, which ends your free Player One AI." },
    ]);
    expect(cantTell.main).toBeUndefined();
    expect(cantTell.others).toEqual([{ kind: "link", to: "/admin/accounts", label: "Connect your own AI" }]);
    expect(cantTell.hideAttempts).toBe(true);
  });

  it("never sends non-owners or read-only views to Accounts", () => {
    const nonOwnerBusy = card({
      model: undefined,
      accounts: [],
      cause: { reason: "trial_busy", resetAt: SUNDAY, untilGiven: true },
    });
    expect(nonOwnerBusy.lines[0]?.text).toBe(
      `It isn't used up, and it should be back by Sunday at ${clock(SUNDAY)}. You can wait: this costs none of your credit.`,
    );
    expect(nonOwnerBusy.others).toEqual([]);

    const readOnlyBusy = noAnswerCard(
      failed({
        model: undefined,
        accounts: [],
        cause: { reason: "trial_busy", resetAt: SUNDAY, untilGiven: true, canConnectOwnAi: true },
      }),
      { canPress: false, canConnect: false, now: NOW },
    );
    expect(readOnlyBusy.others).toEqual([]);
    expect(readOnlyBusy.lines[0]?.text).not.toContain("connect your own AI");

    const nonOwnerUnknown = card({
      model: undefined,
      accounts: [],
      cause: { reason: "trial_unknown" },
    });
    expect(nonOwnerUnknown.lines[0]?.text).toBe("Try again later.");
    expect(nonOwnerUnknown.others).toEqual([]);
  });

  it("keeps the mayHaveActed note on both trial_busy and trial_unknown cards", () => {
    const busyActed = card({
      model: undefined,
      accounts: [],
      mayHaveActed: true,
      cause: { reason: "trial_busy", resetAt: SUNDAY, untilGiven: true, canConnectOwnAi: true },
    });
    expect(busyActed.note).toBe("Check what's already done before you try again.");

    const unknownActed = card({
      model: undefined,
      accounts: [],
      mayHaveActed: true,
      cause: { reason: "trial_unknown", canConnectOwnAi: true },
    });
    expect(unknownActed.note).toBe("Check what's already done before you try again.");
  });

  it("stops claiming 'busy right now' once a router-stated reset time has passed", () => {
    const passed = card({
      model: undefined,
      accounts: [],
      cause: { reason: "trial_busy", resetAt: NOW - 60_000, untilGiven: true, canConnectOwnAi: true },
    });
    expect(passed.title).toBe("Your free Player One AI was busy");
    expect(passed.lines).toEqual([
      {
        text: "It isn't used up, and it should be back by now. Try again, or connect your own AI, which ends your free Player One AI.",
      },
    ]);
    expect(passed.others).toEqual([{ kind: "link", to: "/admin/accounts", label: "Connect your own AI" }]);

    const passedNonOwner = card({
      model: undefined,
      accounts: [],
      cause: { reason: "trial_busy", resetAt: NOW - 60_000, untilGiven: true },
    });
    expect(passedNonOwner.title).toBe("Your free Player One AI was busy");
    expect(passedNonOwner.lines).toEqual([{ text: "It isn't used up, and it should be back by now. Try again." }]);
    expect(passedNonOwner.others).toEqual([]);
  });

  it("renders the trial_ended card with Choose another model as main and Connect your own AI only when allowed", () => {
    const parsed = parseNoAnswer({
      accounts: [],
      cause: { reason: "trial_ended", canConnectOwnAi: true },
      mayHaveActed: false,
      ownMessage: true,
    });
    expect(parsed?.cause).toEqual({ reason: "trial_ended", canConnectOwnAi: true });

    const owner = noAnswerCard(parsed!, { canPress: true, canConnect: true, now: NOW });
    expect(owner.title).toBe("The free Player One AI has ended");
    expect(owner.lines).toEqual([
      { text: "It's no longer on this Arc. Choose another model, or connect your own AI." },
    ]);
    expect(owner.main).toEqual({ kind: "pick-model", label: "Choose another model" });
    expect(owner.others).toEqual([{ kind: "link", to: "/admin/accounts", label: "Connect your own AI" }]);
    expect(owner.hideAttempts).toBe(true);

    const nonOwner = card({
      model: undefined,
      accounts: [],
      cause: { reason: "trial_ended" },
    });
    expect(nonOwner.title).toBe("The free Player One AI has ended");
    expect(nonOwner.lines).toEqual([{ text: "It's no longer on this Arc. Choose another model." }]);
    expect(nonOwner.main).toEqual({ kind: "pick-model", label: "Choose another model" });
    expect(nonOwner.others).toEqual([]);
    expect(nonOwner.hideAttempts).toBe(true);

    const readOnly = withoutPicker(noAnswerCard(parsed!, { canPress: false, canConnect: false, now: NOW }));
    expect(readOnly.lines).toEqual([{ text: "It's no longer on this Arc. Choose another model." }]);
    expect(readOnly.main).toBeUndefined();
    expect(readOnly.others).toEqual([]);

    const acted = card({
      model: undefined,
      accounts: [],
      mayHaveActed: true,
      cause: { reason: "trial_ended", canConnectOwnAi: true },
    });
    expect(acted.note).toBe("Check what's already done before you try again.");
  });
});
