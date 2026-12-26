import { describe, expect, it } from "vitest";
import { computerWaitNoticeFor } from "./computer-wait.js";
import type { QueuedSessionInput } from "./types.js";

const HARNESS = "agent:codex:acp:away-1";
const SENDER = "agent:main:main";

const row = (input: unknown) =>
  ({ deliveryId: "d-1", sessionKey: HARNESS, createdAt: 0, payload: { version: 1, input } }) as QueuedSessionInput;
const fromTeammate = (fromSessionKey: string) =>
  row({ kind: "user", text: "the body", teamChat: { record: { fromSessionKey, headline: "Build is green" } } });

describe("the notice that an input waits for its computer", () => {
  it("tells a teammate's sender which message waits, for what and how long, without the message's own words", () => {
    const notice = computerWaitNoticeFor({
      item: fromTeammate(SENDER),
      computerName: "work-pc",
      sessionLabel: "coder",
    });
    expect(notice).toMatchObject({ sessionKey: SENDER, idempotencyKey: "d-1:waits-for-computer" });
    expect(notice?.input.text).toContain('Your message "Build is green" to coder is waiting');
    expect(notice?.input.text).toContain("work-pc");
    expect(notice?.input.text).toContain("24 hours");
    expect(notice?.input.text).not.toContain("the body");
    expect(notice?.input).not.toHaveProperty("teamChat");
  });

  it("tells the lead of a session that has not carried on after a restart", () => {
    const item = row({ kind: "system", type: "gateway-restart", text: "Carry on." });
    expect(computerWaitNoticeFor({ item, computerName: "work-pc", leadSessionKey: SENDER })?.sessionKey).toBe(SENDER);
    expect(computerWaitNoticeFor({ item, computerName: "work-pc", leadSessionKey: null })).toBeNull();
  });

  it("tells nobody of a message without a teammate sender, or of a session's own", () => {
    const own = fromTeammate(HARNESS);
    const plain = row({ kind: "user", text: "hello" });
    for (const item of [own, plain]) {
      expect(computerWaitNoticeFor({ item, computerName: "work-pc", leadSessionKey: SENDER })).toBeNull();
    }
  });
});
