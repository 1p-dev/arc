import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../agents/confirm/record.js", () => ({ recordConfirmedCall: vi.fn(async () => {}) }));

import { toolCallConfirmOf } from "../agents/confirm/call.js";
import { recordConfirmedCall } from "../agents/confirm/record.js";
import { ARC_PRETEND_CONFIRM_KIND, arcChangeRefusal, pretendChangeText } from "./pretend-confirm.js";

/**
 * An agent that must set the pretend projects (the Ops lead after a roll) does it through the confirm step, in two
 * calls: the first is answered with a token and what it would change, the same call sent again with the token and a
 * reason goes ahead and is recorded. A token never makes any other change, in any other chat, or twice.
 */

const SESSION = "agent:ops:aa:1";
const RUN = "run-1";
const BEFORE = { gateway: { port: 1 } };
const afterWith = (...ids: string[]) => ({ ...BEFORE, arc: { pretendProjectIds: ids } });

const paramsFor = (ids: string[]) => ({ action: "update_config", section: "arc", updates: { pretendProjectIds: ids } });

function ask(
  ids: string[],
  extra: Record<string, unknown> = {},
  over: { sessionKey?: string; runId?: string; before?: unknown; after?: unknown } = {},
) {
  return arcChangeRefusal({
    before: over.before ?? BEFORE,
    after: over.after ?? afterWith(...ids),
    call: toolCallConfirmOf("site_admin", { ...paramsFor(ids), ...extra }),
    sessionKey: over.sessionKey ?? SESSION,
    runId: over.runId ?? RUN,
  });
}

/** The token the first call was answered with. */
function tokenOf(refusal: { message: string } | null): string {
  const found = /confirm: "(confirm-[\w-]+)"/u.exec(refusal?.message ?? "");
  if (!found?.[1]) {
    throw new Error(`no token in: ${refusal?.message}`);
  }
  return found[1];
}

beforeEach(() => {
  vi.mocked(recordConfirmedCall).mockClear();
});

describe("what the call would change, in words", () => {
  it("names the projects made pretend and the ones no longer", () => {
    expect(pretendChangeText(BEFORE, afterWith("p-2", "p-1"))).toBe(
      "make p-1, p-2 pretend (an app opened there is held inside it)",
    );
    expect(pretendChangeText(afterWith("p-1", "p-2"), afterWith("p-2"))).toBe(
      "stop treating p-1 as pretend (an app opened there is no longer held inside it)",
    );
    expect(pretendChangeText(afterWith("p-1"), afterWith("p-2"))).toContain(", and stop treating p-1");
  });
});

describe("an agent's change to the pretend projects asks to be confirmed", () => {
  it("goes ahead with no confirm when the arc section does not change", () => {
    expect(ask(["p-1"], {}, { before: afterWith("p-1"), after: afterWith("p-1") })).toBeNull();
    expect(ask([], {}, { before: BEFORE, after: BEFORE })).toBeNull();
  });

  it("is answered confirm_required with a token and the change, and nothing goes ahead", () => {
    const first = ask(["p-1"]);
    expect(first?.error).toBe("confirm_required");
    expect(first?.message).toContain("this site_admin call would make p-1 pretend");
    expect(tokenOf(first)).toMatch(/^confirm-/u);
    expect(recordConfirmedCall).not.toHaveBeenCalled();
  });

  it("goes ahead when the same call is sent again with the token and a reason, and is recorded once", () => {
    const ticket = tokenOf(ask(["p-1"]));
    expect(ask(["p-1"], { confirm: ticket, reason: "Harness Testing is the test project, after the roll" })).toBeNull();
    expect(recordConfirmedCall).toHaveBeenCalledTimes(1);
    expect(vi.mocked(recordConfirmedCall).mock.calls[0]?.[0]).toMatchObject({
      kind: ARC_PRETEND_CONFIRM_KIND,
      tool: "site_admin",
      sessionKey: SESSION,
      runId: RUN,
      reason: "Harness Testing is the test project, after the roll",
      data: { change: "make p-1 pretend (an app opened there is held inside it)" },
    });
  });

  it("works once: the token is spent", () => {
    const ticket = tokenOf(ask(["p-1"]));
    expect(ask(["p-1"], { confirm: ticket, reason: "why" })).toBeNull();
    const again = ask(["p-1"], { confirm: ticket, reason: "why" });
    expect(again?.error).toBe("confirm_required");
    expect(again?.message).toContain("already used");
  });

  it("asks for a reason when the token comes with none, and does not spend the token", () => {
    const ticket = tokenOf(ask(["p-1"]));
    expect(ask(["p-1"], { confirm: ticket })?.error).toBe("confirm_reason_required");
    expect(ask(["p-1"], { confirm: ticket, reason: "   " })?.error).toBe("confirm_reason_required");
    expect(ask(["p-1"], { confirm: ticket, reason: "now with a reason" })).toBeNull();
  });
});

describe("a token makes only the change it was shown for", () => {
  it("is refused for another list of projects, and the new call is asked again", () => {
    const ticket = tokenOf(ask(["p-1"]));
    const other = ask(["p-1", "p-2"], { confirm: ticket, reason: "why" });
    expect(other?.error).toBe("confirm_required");
    expect(other?.message).toContain("different call");
  });

  it("is refused in another chat, and in another run of the same chat", () => {
    const ticket = tokenOf(ask(["p-1"]));
    expect(ask(["p-1"], { confirm: ticket, reason: "why" }, { sessionKey: "agent:main:aa:2" })?.message).toContain(
      "another chat or another run",
    );
    const second = tokenOf(ask(["p-1"]));
    expect(ask(["p-1"], { confirm: second, reason: "why" }, { runId: "run-2" })?.message).toContain(
      "another chat or another run",
    );
  });

  it("is refused when what the call would change is not what it was", () => {
    const ticket = tokenOf(ask(["p-1"]));
    // The same call, but the config now already lists p-9: it would also stop treating p-9 as pretend.
    const changed = ask(["p-1"], { confirm: ticket, reason: "why" }, { before: afterWith("p-9") });
    expect(changed?.error).toBe("confirm_required");
    expect(changed?.message).toContain("not what it was when that token was issued");
    expect(changed?.message).toContain("stop treating p-9");
  });

  it("takes nothing for a made-up token, and does not spend the real one", () => {
    const ticket = tokenOf(ask(["p-1"]));
    const other = arcChangeRefusal({
      before: BEFORE,
      after: afterWith("p-1"),
      call: toolCallConfirmOf("site_admin", {
        ...paramsFor(["p-1"]),
        confirm: "confirm-not-a-real-token",
        reason: "why",
      }),
      sessionKey: SESSION,
      runId: RUN,
    });
    expect(other?.error).toBe("confirm_required");
    expect(other?.message).toContain("not one this gateway issued");
    // The real token is untouched by that attempt.
    expect(ask(["p-1"], { confirm: ticket, reason: "why" })).toBeNull();
  });
});

describe("what is recorded", () => {
  it("keeps the reason as one plain line", () => {
    const ticket = tokenOf(ask(["p-1"]));
    ask(["p-1"], { confirm: ticket, reason: "line one\n\u001b[31mred‮\nline two" });
    const recorded = vi.mocked(recordConfirmedCall).mock.calls[0]?.[0];
    expect(recorded?.reason).toBe("line one [31mred line two");
  });
});
