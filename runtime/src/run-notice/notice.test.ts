import { describe, expect, it } from "vitest";
import { SYSTEM_ENTRY_TYPE_VALUES } from "../sessions/system-entry.js";
import { RUN_RESULT_SYSTEM_ENTRY_TYPE, runResultDelivery } from "./notice.js";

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
    // Delivered the way a lock's grant is: it waits behind a running turn and wakes an idle one.
    expect(delivery).not.toHaveProperty("steerMode");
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
    const notice = runResultDelivery({ endpointId: "whk_1", sessionKey: "agent:main:main", result: { status } });
    expect(notice.input.kind === "system" ? notice.input.text : "").toContain(`${words} (the command)`);
  });
});
