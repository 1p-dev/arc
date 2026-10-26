/**
 * The one classifier for a change to a public link (lanes/fold.md F5, A28):
 * narrowing only when provably so, everything else widening, and a patch with
 * any widening part widening. The table is the rule; every row is one fact.
 */

import { describe, expect, it } from "vitest";
import type { AgentShareUpdate } from "./share-terms.js";
import { A2A_OPEN_DEFAULT_CAPS } from "./types.js";
import { classifyAgentShareUpdate, type AgentShareCurrent } from "./update-direction.js";

const LIVE: AgentShareCurrent = {
  state: "open",
  caps: { ...A2A_OPEN_DEFAULT_CAPS, dailyAllowance: 100, turnsPerConversation: null },
  originAllowlist: ["https://shop.example", "https://docs.example"],
  originAllowlistUnreadable: false,
  visitorNotice: "Back soon.",
  restoreWithheldTools: false,
};

const ANY_ORIGIN: AgentShareCurrent = { ...LIVE, originAllowlist: [] };
const SUSPENDED: AgentShareCurrent = { ...LIVE, state: "suspended" };
const RESTORED: AgentShareCurrent = { ...LIVE, restoreWithheldTools: true };
const UNREADABLE: AgentShareCurrent = { ...LIVE, originAllowlist: [], originAllowlistUnreadable: true };

const ROWS: Array<[string, AgentShareCurrent, AgentShareUpdate, "widening" | "narrowing" | "none"]> = [
  ["a cap lowered", LIVE, { dailyAllowance: 50 }, "narrowing"],
  ["a guard lowered", LIVE, { turnsPerMinute: 10 }, "narrowing"],
  ["a limit set where there was none", LIVE, { turnsPerConversation: 20 }, "narrowing"],
  ["a cap raised", LIVE, { dailyAllowance: 500 }, "widening"],
  ["a guard raised", LIVE, { concurrentStreams: A2A_OPEN_DEFAULT_CAPS.concurrentStreams + 1 }, "widening"],
  ["a limit turned off", LIVE, { dailyAllowance: null }, "widening"],
  ["any origin narrowed to a list", ANY_ORIGIN, { originAllowlist: ["https://shop.example"] }, "narrowing"],
  ["a list that loses an entry and stays a list", LIVE, { originAllowlist: ["https://shop.example"] }, "narrowing"],
  ["a list that gains an entry", LIVE, { originAllowlist: [...LIVE.originAllowlist, "https://x.example"] }, "widening"],
  ["a list cleared to any origin", LIVE, { originAllowlist: [] }, "widening"],
  ["a list written over one that will not read", UNREADABLE, { originAllowlist: ["https://shop.example"] }, "widening"],
  ["the visitor notice changed", LIVE, { visitorNotice: "We are open." }, "widening"],
  ["the visitor notice cleared", LIVE, { visitorNotice: null }, "widening"],
  ["the withheld tools restored", LIVE, { restoreWithheldTools: true }, "widening"],
  ["the withheld tools withheld again", RESTORED, { restoreWithheldTools: false }, "narrowing"],
  ["suspend", LIVE, { suspended: true }, "narrowing"],
  ["resume", SUSPENDED, { suspended: false }, "widening"],
  ["a narrowing part beside a widening one", LIVE, { dailyAllowance: 50, visitorNotice: "Hi." }, "widening"],
  ["the same values again", LIVE, { dailyAllowance: 100, visitorNotice: "Back soon.", suspended: false }, "none"],
  [
    "the same list in another order",
    LIVE,
    { originAllowlist: ["https://docs.example", "https://shop.example"] },
    "none",
  ],
];

describe("which way a change to a public link goes", () => {
  it.each(ROWS)("%s", (_label, current, update, expected) => {
    expect(classifyAgentShareUpdate(current, update)).toBe(expected);
  });
});
