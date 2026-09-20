import { describe, expect, it } from "vitest";
import {
  A2A_LOCAL_ONLY_RETURN_ROUTE,
  type A2aReturnRoute,
  parseA2aReturnRoute,
  serializeA2aReturnRoute,
} from "./return-route.js";
import { A2A_PUBLIC_TASK_STATES, isTerminalA2aTaskState, normalizeA2aPublicTaskState } from "./task-state.js";

/**
 * The frozen destination, and the public task-state vocabulary beside it.
 *
 * The case that BITES is `reads an unusable route as no route`: a route that
 * cannot be read must not fall back to a default, because the default would send
 * somebody's reply wherever the defaulting happened to point.
 */

const ROUTE: A2aReturnRoute = {
  delivery: { deliver: true, channel: "telegram", accountId: "acct-1", to: "+100", threadId: 7 },
  origin: { provider: "telegram", accountId: "acct-1", to: "+100", threadId: 7 },
};

describe("the frozen return route", () => {
  it("survives a round trip through the column unchanged", () => {
    expect(parseA2aReturnRoute(serializeA2aReturnRoute(ROUTE))).toEqual(ROUTE);
    expect(parseA2aReturnRoute(serializeA2aReturnRoute(A2A_LOCAL_ONLY_RETURN_ROUTE))).toEqual(
      A2A_LOCAL_ONLY_RETURN_ROUTE,
    );
  });

  // THE ONE THAT BITES.
  it("reads an unusable route as no route", () => {
    expect(parseA2aReturnRoute("not json")).toBeNull();
    expect(parseA2aReturnRoute("[]")).toBeNull();
    expect(parseA2aReturnRoute("{}")).toBeNull();
    // `deliver` is the one field that decides whether anything leaves at all, so
    // a route missing it is unreadable rather than "false".
    expect(parseA2aReturnRoute('{"delivery":{"channel":"telegram"}}')).toBeNull();
  });

  it("keeps a numeric thread id numeric", () => {
    const parsed = parseA2aReturnRoute('{"delivery":{"deliver":true,"threadId":12}}');
    expect(parsed?.delivery.threadId).toBe(12);
    expect(parseA2aReturnRoute('{"delivery":{"deliver":true,"threadId":"12"}}')?.delivery.threadId).toBe("12");
  });

  it("drops an empty origin rather than storing one that matches nothing", () => {
    expect(parseA2aReturnRoute('{"delivery":{"deliver":false},"origin":{}}')?.origin).toBeUndefined();
  });
});

describe("the public task-state vocabulary", () => {
  it("names a state it has never heard of unknown", () => {
    expect(normalizeA2aPublicTaskState("teleporting")).toBe("unknown");
    expect(normalizeA2aPublicTaskState(undefined)).toBe("unknown");
    expect(normalizeA2aPublicTaskState("working")).toBe("working");
  });

  it("treats waiting and unreadable states as live, not finished", () => {
    expect(A2A_PUBLIC_TASK_STATES.filter(isTerminalA2aTaskState)).toEqual([
      "completed",
      "canceled",
      "failed",
      "rejected",
    ]);
  });
});
