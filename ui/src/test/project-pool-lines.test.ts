import { describe, expect, it } from "vitest";
import {
  allowedPoolsLine,
  defaultPoolLine,
  followedPoolLine,
  type ProjectPoolForm,
} from "@/components/projects/project-pool-lines";

/** Every state of the form. "market" is on this Arc, "gone" isn't. */
const USES =
  "hats and tasks in this project use this pool, unless the chat or its agent has another pool that this project allows, or you picked one for the chat yourself. Chats on Antigravity CLI use its own sign-in, but only run if their pool allows it.";
const NONE =
  "hats and tasks without their own pool use their agent's pool, or else Default Pool. Chats of an agent set up on a coding harness use that harness's pool in place of Default Pool, unless they run on Arc. Chats on Antigravity CLI use its own sign-in, but only run if their pool allows it.";
const GREY = {
  now: `C${USES}`,
  saved: `After you save, c${USES}`,
  gone: "Nothing can run on this pool, because it isn't on this Arc.",
  none: `C${NONE}`,
  noneSaved: `After you save, c${NONE}`,
};
const LIST = {
  market: "Agents may use Market Pool freely. Any other pool needs the operator's yes.",
  marketSaved: "After you save, agents may use Market Pool freely. Any other pool needs the operator's yes.",
  gone: "No ticked pool is on this Arc.",
  none: "No pools ticked: agents may use Default Pool without asking. Any other pool needs the operator's yes.",
  noneSaved: "No pools ticked: after you save, agents may use Default Pool without asking. Any other pool needs the operator's yes.",
  only: "No pools ticked: agents may use only Market Pool without asking. Any other pool needs the operator's yes.",
  onlySaved: "No pools ticked: after you save, agents may use only Market Pool without asking. Any other pool needs the operator's yes.",
  goneDefault: "No pools ticked, and the default pool, gone, isn't on this Arc.",
  unread: "Tick the pools agents here may use without asking.",
};
const FOLLOWS = {
  market: "No default pool is set, so chats use Market Pool, the first allowed pool. To use another, choose it as the Default pool.",
  marketSaved: "No default pool is chosen, so after you save, chats use Market Pool, the first allowed pool. To use another, choose it as the Default pool.",
  gone: "No default pool is chosen, and the first ticked pool, gone, isn't on this Arc.",
  tip: "Tip: Market Pool is chosen as the default pool but is not ticked under Allowed pools.",
};

type Row = [string | null, string[], keyof typeof GREY, keyof typeof LIST, keyof typeof FOLLOWS | null];
const [M, G] = ["market", "gone"];

const SAVED: Row[] = [
  [null, [], "none", "none", null],
  [null, [M], "now", "market", "market"],
  [null, [G], "gone", "gone", "gone"],
  [null, [G, M], "gone", "market", "gone"],
  [null, [M, G], "now", "market", "market"],
  [M, [], "now", "only", null],
  [M, [M], "now", "market", null],
  [M, [G], "now", "gone", "tip"],
  [M, [G, M], "now", "market", null],
  [M, [M, G], "now", "market", null],
  [G, [], "gone", "goneDefault", null],
  [G, [M], "gone", "market", null],
  [G, [G], "gone", "gone", null],
  [G, [G, M], "gone", "market", null],
  [G, [M, G], "gone", "market", null],
];
const CHANGED: Row[] = [
  [null, [], "noneSaved", "noneSaved", null],
  [null, [M], "saved", "marketSaved", "marketSaved"],
  [null, [G], "gone", "gone", "gone"],
  [null, [G, M], "gone", "marketSaved", "gone"],
  [null, [M, G], "saved", "marketSaved", "marketSaved"],
  [M, [], "saved", "onlySaved", null],
  [M, [M], "saved", "marketSaved", null],
  [M, [G], "saved", "gone", "tip"],
  [M, [G, M], "saved", "marketSaved", null],
  [M, [M, G], "saved", "marketSaved", null],
  [G, [], "gone", "goneDefault", null],
  [G, [M], "gone", "marketSaved", null],
  [G, [G], "gone", "gone", null],
  [G, [G, M], "gone", "marketSaved", null],
  [G, [M, G], "gone", "marketSaved", null],
];
/** The project's list can't be read: Save is open from the start, and only pools that are here can be ticked. */
const UNREADABLE: Row[] = [
  [null, [], "noneSaved", "unread", null],
  [null, [M], "saved", "marketSaved", "marketSaved"],
  [M, [], "saved", "unread", null],
  [M, [M], "saved", "marketSaved", null],
  [G, [], "gone", "unread", null],
  [G, [M], "gone", "marketSaved", null],
];

function check([defaultPoolId, allowedPools, grey, list, follows]: Row, state: Pick<ProjectPoolForm, "dirty" | "listUnreadable">) {
  const form: ProjectPoolForm = {
    poolNames: new Map([["default", "Default Pool"], ["market", "Market Pool"]]),
    defaultPoolId,
    allowedPools,
    ...state,
  };
  expect({ grey: defaultPoolLine(form), list: allowedPoolsLine(form), follows: followedPoolLine(form) }).toEqual({
    grey: GREY[grey],
    list: LIST[list],
    follows: follows && FOLLOWS[follows],
  });
}

describe("the lines of a project's Account pools card, by default pool and ticked pools", () => {
  it.each(SAVED)("as saved: %s, %j", (...row) => {
    check(row, { dirty: false, listUnreadable: false });
  });

  it.each(CHANGED)("changed and not saved yet: %s, %j", (...row) => {
    check(row, { dirty: true, listUnreadable: false });
  });

  it.each(UNREADABLE)("while the saved list can't be read: %s, %j", (...row) => {
    check(row, { dirty: true, listUnreadable: true });
  });
});
