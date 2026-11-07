/**
 * The press's metadata on the user entry: stamped once by the guard, lifted
 * into `__playerOne` by both wire projections, read back from either shape,
 * and never written onto anything but a user message.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CURRENT_SESSION_VERSION, SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { describe, expect, it } from "vitest";
import { guardSessionManager } from "../agents/session-tool-result-guard-wrapper.js";
import { attachPlayerOneTranscriptMeta } from "../gateway/session-utils.fs.js";
import { readMidTurnUiResponse } from "../sessions/transcript-records.js";
import {
  applyUiResponseStampToUserMessage,
  normalizeUiResponseStamp,
  readUiResponseStamp,
  type UiResponseStamp,
} from "./stamp.js";

const stamp: UiResponseStamp = { uiId: "ui_abcdefghijklmnopqrst", round: 1, revision: 2, action: "confirm" };

describe("the uiResponse stamp", () => {
  it("normalises the four fields and nothing looser", () => {
    expect(normalizeUiResponseStamp({ ...stamp, extra: 1 })).toEqual(stamp);
    // `changed` is kept only as `true`: the press changed what the card drew.
    expect(normalizeUiResponseStamp({ ...stamp, changed: true })).toEqual({ ...stamp, changed: true });
    expect(normalizeUiResponseStamp({ ...stamp, changed: "yes" })).toEqual(stamp);
    expect(normalizeUiResponseStamp({ ...stamp, changed: false })).toEqual(stamp);
    expect(readUiResponseStamp({ __playerOne: { uiResponse: { ...stamp, changed: true } } })).toEqual({
      ...stamp,
      changed: true,
    });
    expect(normalizeUiResponseStamp({ ...stamp, round: "1" })).toBeUndefined();
    expect(normalizeUiResponseStamp({ ...stamp, action: " " })).toBeUndefined();
    expect(normalizeUiResponseStamp("x")).toBeUndefined();
  });

  it("stamps a user message once and leaves an assistant message alone", () => {
    const user = { role: "user", content: "T: confirm" };
    const stamped = applyUiResponseStampToUserMessage(user, stamp);
    expect(stamped).toEqual({ ...user, uiResponse: stamp });
    expect(applyUiResponseStampToUserMessage(stamped, { ...stamp, action: "other" })).toBe(stamped);
    const assistant = { role: "assistant", content: "ok" };
    expect(applyUiResponseStampToUserMessage(assistant, stamp)).toBe(assistant);
    expect(applyUiResponseStampToUserMessage(user, undefined)).toBe(user);
  });

  it("reads the persisted and the wire spellings, and a drained steer's details", () => {
    expect(readUiResponseStamp({ role: "user", uiResponse: stamp })).toEqual(stamp);
    expect(readUiResponseStamp({ role: "user", __playerOne: { uiResponse: stamp } })).toEqual(stamp);
    expect(readUiResponseStamp({ role: "user" })).toBeUndefined();
    expect(
      readMidTurnUiResponse({
        type: "custom_message",
        customType: "player-one.mid_turn_message",
        details: { uiResponse: stamp },
      }),
    ).toEqual(stamp);
    expect(
      readMidTurnUiResponse({ type: "custom_message", customType: "other", details: { uiResponse: stamp } }),
    ).toBeUndefined();
  });

  it("is lifted into __playerOne by the wire projection, off the top level", () => {
    const wire = attachPlayerOneTranscriptMeta(
      { role: "user", content: "x", clientMessageId: "press-1", uiResponse: stamp },
      { id: "e1", seq: 3 },
    ) as Record<string, unknown>;
    expect(wire.uiResponse).toBeUndefined();
    expect(wire.clientMessageId).toBeUndefined();
    expect(wire.__playerOne).toEqual({ clientMessageId: "press-1", uiResponse: stamp, id: "e1", seq: 3 });
  });

  it("is applied by the session-manager guard on the way to disk, beside the client message id", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-ui-cards-stamp-"));
    try {
      const transcript = path.join(dir, "session.jsonl");
      fs.writeFileSync(
        transcript,
        `${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: "s1", timestamp: new Date(0).toISOString(), cwd: dir })}\n`,
      );
      const guarded = guardSessionManager(SessionManager.open(transcript), {
        clientMessageId: "press-1",
        uiResponse: stamp,
      });
      guarded.appendMessage({ role: "user", content: [{ type: "text", text: "T: confirm" }], timestamp: 1 } as never);
      guarded.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: "done" }],
        timestamp: 2,
        stopReason: "stop",
        usage: { input: 0, output: 0, totalTokens: 0 },
      } as never);
      const rows = fs
        .readFileSync(transcript, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { type: string; message?: Record<string, unknown> })
        .filter((row) => row.type === "message");
      expect(rows[0]?.message).toMatchObject({ role: "user", clientMessageId: "press-1", uiResponse: stamp });
      expect(readUiResponseStamp(rows[1]?.message)).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
