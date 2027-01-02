/** The entry's last lines: true for the accounts the install has. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { AccountPool } from "../../agents/routing/pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { credentialIdentity } from "../harness-pool/credential-identity.js";
import { writeHarnessPoolRecord } from "../harness-pool/list-store.js";
import { accountUpgradeText } from "./account-wording.js";
import { accountsBillingIn, whatStaysText } from "./what-stays.js";

const KEY = "fx-router:key";
const FLAT = "fx-router:flat";
const account = (displayName: string) => ({
  type: "api_key" as const,
  provider: "fx-router",
  key: `key-${displayName}`,
  metadata: { displayName },
});
const at = "2026-12-01T10:00:00.000Z";
const flat = { mode: "flat_rate" as const, by: "operator" as const, at };
const perUse = { mode: "pay_per_use" as const, by: "operator" as const, at };
const yes = { by: "operator" as const, at: 1, via: "page" as const, phrase: "pay_per_use" as const };
/** One key that is billed per use, allowed for chat, and one flat-rate account. */
const store: AuthProfileStore = {
  version: 1,
  accountYesSince: 1,
  profiles: { [KEY]: account("Company key"), [FLAT]: account("Team plan") },
  accountPlace: { [KEY]: "routable", [FLAT]: "routable" },
  accountYes: { [KEY]: { chat: yes } },
  ownerBilling: { [FLAT]: { default: flat } },
};

describe("whatStaysText", () => {
  const entry = { question: "An update changed who pays", context: "" };
  const payers = (...billing: string[]) => ({ ...entry, payers: { billing } });
  const stays = "**The changes above left your account pools and the order of the accounts in them as they were.**";
  const plan = "if its provider sells extra usage.";

  it("names the accounts that can add to a bill on a line of its own", () => {
    expect(whatStaysText([payers(KEY)], store)).toBe(
      `${stays}\n\n**Can add to a bill:** Company key. A plan can also charge past its limits ${plan}`,
    );
  });

  it("speaks only of accounts billed per use where it finds none, and says what a plan can do", () => {
    expect(whatStaysText([payers()], store)).toBe(
      `${stays}\n\nNone of the accounts Arc uses by itself in these pools is billed per use. A plan can still charge past its limits ${plan}`,
    );
  });

  it("doesn't say that none is where something couldn't be read", () => {
    const unread = whatStaysText([{ ...payers(), unread: true }], store);
    expect(unread).not.toContain("None of the accounts");
    expect(unread).toContain("Not everything could be read");
    expect(whatStaysText([{ ...payers(KEY), unread: true }], store)).toContain("so other accounts may too");
  });

  it("speaks of a harness's own account list by its name", () => {
    const own = { ...entry, payers: { billing: [], ownLists: ["Codex's own account list"] } };
    expect(whatStaysText([own], store)).toContain("Any account in Codex's own account list that bills per use.");
  });

  it("says that no other account pays where only a failing model's answer changed", () => {
    expect(whatStaysText([entry], store)).toBe(`${stays}\n\nNo other account pays because of this.`);
  });

  it("adds nothing to an entry that only names what couldn't be read", () => {
    expect(whatStaysText([{ ...entry, onlyUnread: true, unread: true }], store)).toBeUndefined();
  });
});

describe("accountsBillingIn", () => {
  let root = "";
  const accountOrder = [KEY, FLAT, "fx-router:gone"];
  const pool: AccountPool = { id: "main", name: "Main", isDefault: false, accountOrder, strategy: { kind: "inherit" } };
  const billing = (over: Partial<AuthProfileStore> = {}, harnesses: string[] = [], pools = [pool]) =>
    accountsBillingIn("main", harnesses, pools, { ...store, ...over });
  const chatOff = { [KEY]: "not_routable" as const, [FLAT]: "routable" as const };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "what-stays-"));
    setRoutingDbPathForTests(path.join(root, "routing.db"));
  });

  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("names a key allowed for chat, and neither a flat-rate account nor a removed one", () => {
    expect(billing()).toEqual([KEY]);
    expect(accountsBillingIn("other", [], [pool], store)).toEqual([]);
    expect(accountsBillingIn("default", [], [], store)).toEqual([KEY]);
  });

  it("names a key that is off for chat and on for another use, unless the pool has that use off", () => {
    const forVoice = {
      accountPlace: chatOff,
      accountKindPlaces: { [KEY]: { places: { transcription: "routable" as const } } },
      accountYes: { [KEY]: { transcription: yes } },
    };
    const used = {
      ...forVoice,
      profiles: { ...store.profiles, [KEY]: { ...account("Voice key"), provider: "openai" } },
    };
    expect(billing(used)).toEqual([KEY]);
    expect(billing(used, [], [{ ...pool, disabledKinds: { transcription: true } }])).toEqual([]);
    expect(billing({ accountPlace: chatOff, accountYes: {} })).toEqual([]);
  });

  it("names an account paused until a time, and none that is paused for good or off in Arc", () => {
    expect(billing({ operatorDisabled: { [KEY]: { setAt: 1, until: Date.now() + 60_000 } } })).toEqual([KEY]);
    expect(billing({ operatorDisabled: { [KEY]: { setAt: 1 } } })).toEqual([]);
  });

  it("names a flat-rate account with one per-use model while the account is on", () => {
    const mixed = { ownerBilling: { [FLAT]: { default: flat, models: { alpha: perUse } } } };
    expect(billing(mixed)).toEqual([KEY, FLAT]);
    expect(billing({ ...mixed, accountPlace: { ...store.accountPlace, [FLAT]: "not_routable" } })).toEqual([KEY]);
  });

  it("names a key off for chat only for a harness that has a yes for it", () => {
    const off = { accountPlace: chatOff, accountYes: {} };
    expect(billing(off, ["codex"])).toEqual([]);
    const fingerprint = credentialIdentity(store, KEY);
    const harnessYes = { at: 1, via: "page" as const, phrase: "pay_per_use" as const, fingerprint };
    writeHarnessPoolRecord("codex", { accounts: [{ profileId: KEY, yes: harnessYes }] });
    expect(billing(off, ["codex"])).toEqual([KEY]);
    expect(billing(off, ["claude"])).toEqual([]);
    expect(billing(off, ["codex"], [{ ...pool, disabledKinds: { chat: true } }])).toEqual([]);
  });

  it("names a coding plan's key only where its vendor's per-use models have a yes", () => {
    const key = { type: "api_key" as const, provider: "volcengine-plan", key: "k" };
    const plan = { profiles: { [KEY]: key }, accountYes: {} };
    expect(billing(plan)).toEqual([]);
    expect(billing({ ...plan, accountYes: { [KEY]: { chat: yes } } })).toEqual([KEY]);
  });
});

describe("the title of the part on accounts", () => {
  const none = {
    since: "28 Dec 2026",
    picked: [],
    placed: [],
    channelStarts: [],
    poolStepsIn: [],
    listOrders: [],
    singleModelRules: [],
    skipped: [],
  };
  const skipped = {
    entries: [{ harness: "claude", model: "fx/alpha", account: "a" }],
    when: "first" as const,
    poolIds: ["main"],
  };
  const text = (over: Partial<Parameters<typeof accountUpgradeText>[0]>) =>
    accountUpgradeText({ ...none, ...over }, (id) => id, []);
  const rule = { id: "r1", when: [{ provider: "channel", value: "telegram" }], use: { models: ["fx/alpha"] } };
  const singleModelRules = [{ rule, model: "fx/alpha" }];
  const title = (over: Partial<Parameters<typeof accountUpgradeText>[0]>) =>
    accountUpgradeText({ ...none, ...over }, (id) => id, [])?.question;

  it("says who pays only where another account pays from the start", () => {
    expect(title({ channelStarts: ["a"], poolStepsIn: ["a"] })).toBe("An update changed who pays");
    expect(title({ poolStepsIn: ["a"] })).toBe("An update changed what happens at an account's limit");
    expect(title({ listOrders: ["fx/alpha"] })).toBe("An update changed what happens at an account's limit");
    expect(title({ singleModelRules })).toBe("An update changed what happens when a model fails");
    expect(title({ poolStepsIn: ["a"], singleModelRules })).toBe(
      "An update changed what happens at a limit or when a model fails",
    );
    expect(title({})).toBeUndefined();
  });

  it("puts under the limit's heading only what happens at a limit", () => {
    const limit = "**When an account reaches its limit**";
    const starts = "Where your routing names an account for a channel (a), new chats there";
    const step = "To take an account off a routing entry";
    const both = text({ channelStarts: ["a"], poolStepsIn: ["a"] })?.context ?? "";
    expect(both.startsWith(`**Another account may pay**\n\n- ${starts}`)).toBe(true);
    expect(both.indexOf(limit)).toBeGreaterThan(both.indexOf(starts));
    expect(both.split(step)).toHaveLength(2);
    const alone = text({ channelStarts: ["a"] })?.context ?? "";
    expect(alone).not.toContain(limit);
    expect(alone).toContain(step);
    expect(alone).not.toContain("stepping in");
    expect(text({ listOrders: ["fx/alpha"] })?.context.startsWith(limit)).toBe(true);
  });

  it("gives the day of the update for a rule with one model", () => {
    expect(text({ singleModelRules })?.context).toContain("`fx/alpha`. Since the update on 28 Dec 2026, a message in");
  });

  it("says that Arc reads a model list differently where it leaves out an entry for a coding harness", () => {
    const reads = "An update changed how Arc reads a model list";
    expect(title({ skipped: [skipped] })).toBe(reads);
    expect(title({ skipped: [{ ...skipped, when: "fails" }] })).toBe(reads);
    expect(title({ skipped: [skipped], poolStepsIn: ["a"] })).toBe(`${reads} and what happens at an account's limit`);
    expect(title({ skipped: [skipped], singleModelRules })).toBe(`${reads} and what happens when a model fails`);
    expect(title({ skipped: [skipped], channelStarts: ["a"] })).toBe("An update changed who pays");
  });

  it("names the entry and says only that another account may pay, never which one did", () => {
    const has =
      "Your default model list has an entry set to run on a coding harness: `fx/alpha` on **a** for Claude Code.";
    const first = text({ skipped: [skipped] })?.context;
    expect(first).toBe(
      `**Another account may pay**\n\n- ${has} Since the update on 28 Dec 2026, chats and jobs that follow the list on Arc leave it out, so another account may pay than before. To use \`fx/alpha\` on **a** in one chat, send this there: \`/model fx/alpha@a\`.`,
    );
    expect(text({ skipped: [{ ...skipped, auto: true }] })?.context).toContain("Auto pick on Arc leaves it out");
    const fails = text({ skipped: [{ ...skipped, when: "fails" }] });
    expect(fails?.context).toBe(
      `**When a model fails**\n\n- ${has} Since the update on 28 Dec 2026, chats and jobs that follow the list on Arc no longer go on to it when a model ahead can't answer. Another account may then pay than before, or there may be no answer.`,
    );
    const failsIn = (provider: string) =>
      text({ skipped: [{ ...skipped, when: "fails", rule: { ...rule, when: [{ provider, value: "x" }] } }] })?.context;
    expect(failsIn("agent")).toContain("chats and jobs that follow the list on Arc no longer go on to it");
    expect(text({ skipped: [{ ...skipped, when: "fails", chat: "Invoices" }] })?.context).toContain(
      "Chat **Invoices**: its own routing has an entry set to run on a coding harness: `fx/alpha` on **a** for Claude Code. Since the update on 28 Dec 2026, this chat no longer goes on to it when a model ahead can't answer.",
    );
    for (const provider of ["channel", "surface", "voice", "project", "pool"]) {
      expect(failsIn(provider)).toContain("messages from the web app and jobs on Arc no longer go on to it");
    }
    expect(whatStaysText([fails!], store)).not.toContain("No other account pays because of this.");
  });

  it("gives no step to an account no chat can be put on", () => {
    const [entry] = skipped.entries;
    const gone = { ...entry, unpickable: true as const };
    expect(text({ skipped: [{ ...skipped, entries: [gone] }] })?.context).not.toContain("/model");
    const other = { harness: "claude", model: "fx/beta" };
    expect(text({ skipped: [{ ...skipped, entries: [gone, other] }] })?.context).toContain("`/model fx/beta`.");
  });

  it("says only that a model further down could be tried where the list behind has an entry Arc leaves out", () => {
    const [single] = singleModelRules;
    const before = (over: object) => text({ singleModelRules: [{ ...single, ...over }] })?.context;
    expect(before({})).toContain("Before, the next model of your general default could answer.");
    expect(before({ further: true })).toContain("Before, a model further down your general default could be tried.");
    expect(before({ further: true, behindPool: true })).toContain(
      "a model further down your pool's routing could be tried.",
    );
  });
});
