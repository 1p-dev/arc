import { afterEach, describe, expect, it } from "vitest";
import { resolveGlobalMap } from "../../shared/global-singleton.js";
import * as execReason from "../exec-confirm/reason.js";
import * as execTokens from "../exec-confirm/tokens.js";
import { cleanConfirmReason, MAX_CONFIRM_REASON_CHARS } from "./reason.js";
import {
  clearConfirmTokensForTest,
  CONFIRM_TOKEN_TTL_MS,
  consumeConfirmToken,
  issueConfirmToken,
  MAX_LIVE_TOKENS_PER_SESSION,
  type ConfirmBinding,
} from "./tokens.js";

/**
 * The shared confirm token (A-1126-37): one token, one exact call, one run, once, for a couple of minutes. These are
 * the ways an agent, or a second session, could try to stretch a token past the call it was shown for.
 */

const NOW = 1_800_000_000_000;
const CALL: ConfirmBinding = {
  kind: "workspace:cross-project",
  sessionKey: "agent:coder:main",
  runId: "run-1",
  parts: { tool: "workspace_write_file", workspaceId: "ws-home", path: "notes/today.md", content: "hello" },
  fingerprint: "ws-home|project-home",
};

const issue = (binding: ConfirmBinding = CALL, now = NOW) => issueConfirmToken(binding, now).token;

afterEach(() => {
  clearConfirmTokensForTest();
});

describe("a shared confirm token", () => {
  it("confirms the exact call it was issued for, once", () => {
    const token = issue();
    expect(consumeConfirmToken(token, CALL, NOW + 1)).toEqual({ ok: true });
    expect(consumeConfirmToken(token, CALL, NOW + 2)).toEqual({ ok: false, refusal: "unknown-or-used" });
  });

  it("confirms nothing from another session or another run of the same session", () => {
    expect(consumeConfirmToken(issue(), { ...CALL, sessionKey: "agent:other:main" }, NOW)).toEqual({
      ok: false,
      refusal: "other-run",
    });
    expect(consumeConfirmToken(issue(), { ...CALL, runId: "run-2" }, NOW)).toEqual({ ok: false, refusal: "other-run" });
  });

  it.each([
    ["another workspace", { workspaceId: "ws-other" }, "workspaceId"],
    ["another path", { path: "notes/other.md" }, "path"],
    ["other content in a write", { content: "hello, changed" }, "content"],
    ["another tool", { tool: "workspace_delete_file" }, "tool"],
  ])("confirms nothing for %s, and names the part that differs", (_what, change, part) => {
    expect(consumeConfirmToken(issue(), { ...CALL, parts: { ...CALL.parts, ...change } }, NOW)).toEqual({
      ok: false,
      refusal: "other-part",
      part,
    });
  });

  it("confirms nothing for a call with a part left out or a part added", () => {
    const { content: _content, ...fewer } = CALL.parts;
    expect(consumeConfirmToken(issue(), { ...CALL, parts: fewer }, NOW)).toEqual({
      ok: false,
      refusal: "other-part",
      part: "content",
    });
    expect(consumeConfirmToken(issue(), { ...CALL, parts: { ...CALL.parts, mode: "append" } }, NOW)).toEqual({
      ok: false,
      refusal: "other-part",
      part: "mode",
    });
  });

  it("confirms nothing of another kind: an exec token is no workspace token, and the other way round", () => {
    const fromExec = execTokens.issueConfirmToken(
      {
        classId: "recursive-force-delete",
        command: "rm -rf build",
        cwd: "/w",
        sessionKey: CALL.sessionKey,
        runId: CALL.runId,
        fingerprint: "f",
      },
      NOW,
    ).token;
    expect(consumeConfirmToken(fromExec, CALL, NOW).ok).toBe(false);
    const forWorkspace = issue();
    expect(
      execTokens.consumeConfirmToken(
        forWorkspace,
        {
          classId: "recursive-force-delete",
          command: "rm -rf build",
          cwd: "/w",
          sessionKey: CALL.sessionKey,
          runId: CALL.runId,
          fingerprint: "f",
        },
        NOW,
      ).ok,
    ).toBe(false);
    // Same parts, other kind.
    expect(consumeConfirmToken(issue(), { ...CALL, kind: "workspace:other" }, NOW)).toEqual({
      ok: false,
      refusal: "other-kind",
    });
  });

  it("confirms nothing once the facts the agent was shown have changed", () => {
    expect(consumeConfirmToken(issue(), { ...CALL, fingerprint: "ws-home|project-elsewhere" }, NOW)).toEqual({
      ok: false,
      refusal: "facts-changed",
    });
  });

  it("lasts its few minutes and no longer", () => {
    expect(consumeConfirmToken(issue(), CALL, NOW + CONFIRM_TOKEN_TTL_MS - 1)).toEqual({ ok: true });
    expect(consumeConfirmToken(issue(), CALL, NOW + CONFIRM_TOKEN_TTL_MS)).toEqual({ ok: false, refusal: "expired" });
    expect(consumeConfirmToken(issue(), CALL, Number.NaN)).toEqual({ ok: false, refusal: "expired" });
  });

  it("is spent by a wrong try, so it cannot be tried on another call and then still work for its own", () => {
    const token = issue();
    expect(consumeConfirmToken(token, { ...CALL, parts: { ...CALL.parts, path: "elsewhere.md" } }, NOW).ok).toBe(false);
    expect(consumeConfirmToken(token, CALL, NOW)).toEqual({ ok: false, refusal: "unknown-or-used" });
  });

  it("retires a looping session's own oldest tokens, never another session's", () => {
    const other = issue({ ...CALL, sessionKey: "agent:other:main" });
    const mine = Array.from({ length: MAX_LIVE_TOKENS_PER_SESSION + 3 }, (_, i) => issue(CALL, NOW + i));
    expect(consumeConfirmToken(mine[0], CALL, NOW + 100).ok).toBe(false);
    expect(consumeConfirmToken(mine.at(-1) as string, CALL, NOW + 100)).toEqual({ ok: true });
    expect(consumeConfirmToken(other, { ...CALL, sessionKey: "agent:other:main" }, NOW + 100)).toEqual({ ok: true });
  });

  it("keeps the call's parts only as hashes, and the token says nothing of them", () => {
    const token = issue();
    const stored = JSON.stringify([
      ...resolveGlobalMap<string, unknown>(Symbol.for("player-one.confirm.tokens")).values(),
    ]);
    for (const value of Object.values(CALL.parts)) {
      expect(stored).not.toContain(`"${value}"`);
      expect(token).not.toContain(value);
    }
  });
});

describe("a confirm reason", () => {
  it("is exec's own cleaning, one module for every tool", () => {
    expect(execReason.cleanConfirmReason).toBe(cleanConfirmReason);
    expect(execReason.MAX_CONFIRM_REASON_CHARS).toBe(MAX_CONFIRM_REASON_CHARS);
  });

  it("is one plain line: control, bidi and separator characters become spaces, and it is capped", () => {
    expect(cleanConfirmReason("moving\nthe‮ notes over\u001b[31m")).toBe("moving the notes over [31m");
    expect(cleanConfirmReason(" \n\t ")).toBeUndefined();
    expect(cleanConfirmReason("x".repeat(MAX_CONFIRM_REASON_CHARS + 50))).toHaveLength(MAX_CONFIRM_REASON_CHARS);
  });
});
