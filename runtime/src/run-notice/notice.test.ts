import { describe, expect, it } from "vitest";
import { SYSTEM_ENTRY_TYPE_VALUES } from "../sessions/system-entry.js";
import { RUN_RESULT_SYSTEM_ENTRY_TYPE, runNoticeExpiredDelivery, runResultDelivery } from "./notice.js";
import { readRunResult } from "./payload.js";

/**
 * A run's result reaches its session as a typed system turn through the
 * durable queue, keyed on the endpoint so the one post a URL takes lands once,
 * in words the runtime writes from the checked fields.
 */

describe("a run's result as the notice its session gets", () => {
  const delivery = runResultDelivery({
    endpointId: "whk_abc",
    sessionKey: "agent:arc-coder:acp:82d228ef-a209-420e-b6f4-ab2ba3968b7b",
    result: {
      status: "pass",
      rc: 0,
      sha: "d170422dd8",
      runner: "afl",
      seconds: 955,
      log: "/logs/afl.log",
      check: "tsgo",
    },
  });

  it("is a typed run-result turn into the session that minted the URL, keyed once per URL", () => {
    expect(delivery).toMatchObject({
      sessionKey: "agent:arc-coder:acp:82d228ef-a209-420e-b6f4-ab2ba3968b7b",
      idempotencyKey: "run-result:whk_abc",
      input: { kind: "system", type: "run-result" },
    });
    expect(SYSTEM_ENTRY_TYPE_VALUES).toContain(RUN_RESULT_SYSTEM_ENTRY_TYPE);
    // Interrupt-steered: joins an open running turn (T-1201) and wakes an idle or reaped session.
    expect(delivery).toHaveProperty("steerMode", "interrupt");
  });

  it("says what happened in the runtime's words, with the facts and the log", () => {
    const text = delivery.input.kind === "system" ? delivery.input.text : "";
    expect(text).toContain("it passed (tsgo, on afl, at d170422dd8, exit code 0, 955 s)");
    expect(text).toContain("Its log: /logs/afl.log.");
    expect(text).toContain("not from a person");
    expect(delivery.input.kind === "system" ? delivery.input.data : undefined).toMatchObject({
      source: "run-notice",
      status: "pass",
      uiMessage: "Run pass: tsgo on afl",
    });
  });

  it.each([
    ["fail", "it failed"],
    ["error", "it could not run its command"],
    ["stopped", "it was stopped before it finished"],
  ] as const)("says a %s plainly", (status, words) => {
    const notice = runResultDelivery({
      endpointId: "whk_1",
      sessionKey: "agent:main:main",
      result: { status },
    });
    expect(notice.input.kind === "system" ? notice.input.text : "").toContain(`${words} (the command)`);
  });
});

describe("a URL that expired with no result, as the notice its session gets", () => {
  const EXPIRES_AT = Date.parse("2026-11-24T18:00:00.000Z");
  const delivery = runNoticeExpiredDelivery({
    endpointId: "whk_abc",
    sessionKey: "agent:arc-coder:acp:1",
    expiresAt: EXPIRES_AT,
  });
  const textOf = (d: typeof delivery) => (d.input.kind === "system" ? d.input.text : "");

  it("is the same run-result turn, marked expired in its data, keyed apart from the result once per URL", () => {
    expect(delivery).toMatchObject({
      sessionKey: "agent:arc-coder:acp:1",
      idempotencyKey: "run-result-expired:whk_abc",
      input: {
        kind: "system",
        type: RUN_RESULT_SYSTEM_ENTRY_TYPE,
        data: {
          source: "run-notice",
          endpointId: "whk_abc",
          status: "expired",
          expiresAt: EXPIRES_AT,
        },
      },
    });
    expect(delivery.idempotencyKey).not.toBe(
      runResultDelivery({ endpointId: "whk_abc", sessionKey: "s", result: { status: "pass" } }).idempotencyKey,
    );
    expect(delivery).toHaveProperty("steerMode", "interrupt");
  });

  it("says the run never reported back before the expiry, to check the run itself and mint a new URL", () => {
    const text = textOf(delivery);
    expect(text).toContain("never reported back before that URL expired (at 2026-11-24T18:00:00.000Z)");
    expect(text).toContain("Check the run yourself");
    expect(text).toContain("get a new URL with run_notice for any new run");
    expect(text).toContain("not from the run or a person");
    expect(text).not.toContain("refused");
  });

  it("says a post was refused only when one was", () => {
    const refused = runNoticeExpiredDelivery({
      endpointId: "whk_abc",
      sessionKey: "agent:arc-coder:acp:1",
      expiresAt: EXPIRES_AT,
      refusedPost: true,
    });
    expect(textOf(refused)).toContain("A post did reach it, but it was refused, so no result was delivered.");
  });
});

describe("a posted label with spaces", () => {
  it("reaches the notice hyphenated, as one token", () => {
    const read = readRunResult({ status: "fail", check: "tsgo check", rc: 2 });
    if (!read.ok) {
      throw new Error(read.error);
    }
    const posted = runResultDelivery({ endpointId: "whk_def", sessionKey: "agent:main:main", result: read.result });
    const text = posted.input.kind === "system" ? posted.input.text : "";
    expect(text).toContain("it failed (tsgo-check, exit code 2)");
    expect(text).not.toContain("tsgo check");
    expect(posted.input.kind === "system" ? posted.input.data?.uiMessage : undefined).toBe("Run fail: tsgo-check");
  });
});
