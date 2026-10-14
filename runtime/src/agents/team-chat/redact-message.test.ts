import { describe, expect, it } from "vitest";
import { redactSensitiveText } from "../../logging/redact.js";
import { redactTeamChatMessage } from "./runtime-thread.js";

/**
 * 0.3.197 shakedown, abnormality 14. The driver planted
 * `CONTROL-TOKEN sk-shakedown-…-planted-for-scan` in a teammate delivery. It
 * came back from `oc_sessions_history` as `sk-sha…scan` under a "sensitive
 * content redacted" notice, and arrived in the driver's chat over team chat
 * COMPLETE AND UNREDACTED. One string, two ways into another agent's context,
 * two behaviours.
 *
 * The record decides which way to close it. `sessions_history` redacts because
 * of the reason written in its own code -- "prevents sensitive data leakage via
 * sessions_history" (OC-07) -- and `logging.redactSensitive` describes the mode
 * as masking sensitive payload fields in shared output. Both are about content
 * crossing out of the session that wrote it into one that reads it, which is
 * precisely what a teammate delivery is. So both redact, and these pins say
 * they agree on the same string.
 */

const PLANTED = "CONTROL-TOKEN sk-shakedown-NOTAREALSECRET-4c1f9d2e-planted-for-scan";

describe("a teammate message carrying a secret-shaped string", () => {
  it("masks the shakedown's own planted control", () => {
    const { text, redacted } = redactTeamChatMessage(`Verdict 2.1 passed. ${PLANTED}`);

    expect(redacted).toBe(true);
    expect(text).not.toContain(PLANTED);
    expect(text).toContain("Verdict 2.1 passed.");
  });

  it("agrees with the read path on the same string", () => {
    // The two surfaces the shakedown found disagreeing. `sessions_history`
    // sanitises with exactly this function, so comparing against it is the
    // agreement, not a restatement of the pattern list.
    const { text } = redactTeamChatMessage(PLANTED);

    expect(text.startsWith(redactSensitiveText(PLANTED))).toBe(true);
  });

  it("tells the recipient it happened, in the message it reads", () => {
    const { text } = redactTeamChatMessage(PLANTED);

    expect(text).toContain("[Notice: sensitive content redacted before delivery.]");
  });

  it.each([
    ["an openai-shaped key", "here you go: sk-abcd1234efgh5678"],
    ["a bearer header", "Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345"],
    ["an env assignment", 'API_TOKEN="hunter2-hunter2-hunter2"'],
    ["a Player One telephony line key", "the line key is ek_abcd1234efgh"],
  ])("masks %s", (_label, message) => {
    const { text, redacted } = redactTeamChatMessage(message);

    expect(redacted).toBe(true);
    expect(text).toContain("Notice: sensitive content redacted");
  });

  it("leaves an ordinary message exactly as the sender wrote it", () => {
    const message = "Lane 2.1 is green. The receiver answered on its next turn, once.";
    const { text, redacted } = redactTeamChatMessage(message);

    expect(redacted).toBe(false);
    // Byte-identical, and no notice bolted onto a message that needed none.
    expect(text).toBe(message);
  });

  it("does not mistake an ordinary hyphenated word for a token", () => {
    const { redacted } = redactTeamChatMessage("the sk-team will review it");

    expect(redacted).toBe(false);
  });
});
