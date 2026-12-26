/**
 * A program session this runtime started itself is marked on the chat's row (`setCliSessionId` with `startedHere`);
 * one it only resumed never gains the mark, and a marked one keeps it when resumed (`agents/cli-session.ts`).
 */
import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../config/sessions.js";
import { cliSessionIsMarked, getCliSessionId, setCliSessionId } from "./cli-session.js";

const entry = (fields: Partial<SessionEntry> = {}): SessionEntry =>
  ({ sessionId: "s1", updatedAt: 0, ...fields }) as SessionEntry;

describe("setCliSessionId and the mark", () => {
  it("marks a session started here", () => {
    const row = entry();
    setCliSessionId(row, "codex-cli", "thread-1", { startedHere: true });
    expect(row.cliSessionMarks).toEqual({ "codex-cli": "thread-1" });
    expect(getCliSessionId(row, "codex-cli")).toBe("thread-1");
    expect(cliSessionIsMarked(row, "codex-cli", "thread-1")).toBe(true);
  });

  it("records a session without startedHere and leaves it unmarked", () => {
    const row = entry();
    setCliSessionId(row, "codex-cli", "thread-1");
    expect(getCliSessionId(row, "codex-cli")).toBe("thread-1");
    expect(row.cliSessionMarks).toBeUndefined();
    expect(cliSessionIsMarked(row, "codex-cli", "thread-1")).toBe(false);
  });

  it("records a session with startedHere false and leaves it unmarked", () => {
    const row = entry();
    setCliSessionId(row, "claude-cli", "abc", { startedHere: false });
    expect(row.claudeCliSessionId).toBe("abc");
    expect(row.cliSessionMarks).toBeUndefined();
  });

  it("never marks an old session that is only resumed", () => {
    const row = entry({ cliSessionIds: { "codex-cli": "old-thread" } });
    setCliSessionId(row, "codex-cli", "old-thread", { startedHere: false });
    expect(cliSessionIsMarked(row, "codex-cli", "old-thread")).toBe(false);
    expect(row.cliSessionMarks).toBeUndefined();
  });

  it("keeps a marked session marked when it is resumed", () => {
    const row = entry();
    setCliSessionId(row, "codex-cli", "thread-1", { startedHere: true });
    setCliSessionId(row, "codex-cli", "thread-1");
    expect(cliSessionIsMarked(row, "codex-cli", "thread-1")).toBe(true);
    expect(row.cliSessionMarks).toEqual({ "codex-cli": "thread-1" });
  });

  it("leaves the earlier mark in place when a different session is only resumed", () => {
    const row = entry();
    setCliSessionId(row, "codex-cli", "thread-1", { startedHere: true });
    setCliSessionId(row, "codex-cli", "thread-2");
    expect(getCliSessionId(row, "codex-cli")).toBe("thread-2");
    expect(row.cliSessionMarks).toEqual({ "codex-cli": "thread-1" });
    expect(cliSessionIsMarked(row, "codex-cli", "thread-2")).toBe(false);
  });

  it("moves the mark to a newer session started here", () => {
    const row = entry();
    setCliSessionId(row, "codex-cli", "thread-1", { startedHere: true });
    setCliSessionId(row, "codex-cli", "thread-2", { startedHere: true });
    expect(cliSessionIsMarked(row, "codex-cli", "thread-1")).toBe(false);
    expect(cliSessionIsMarked(row, "codex-cli", "thread-2")).toBe(true);
  });

  it("marks the trimmed id and ignores an empty one", () => {
    const row = entry();
    setCliSessionId(row, "codex-cli", "  thread-1  ", { startedHere: true });
    expect(row.cliSessionMarks).toEqual({ "codex-cli": "thread-1" });
    setCliSessionId(row, "codex-cli", "   ", { startedHere: true });
    expect(row.cliSessionMarks).toEqual({ "codex-cli": "thread-1" });
    expect(getCliSessionId(row, "codex-cli")).toBe("thread-1");
  });
});

describe("cliSessionIsMarked", () => {
  it("is true only for the marked id", () => {
    const row = entry({ cliSessionMarks: { "codex-cli": "thread-1" } });
    expect(cliSessionIsMarked(row, "codex-cli", "thread-1")).toBe(true);
    expect(cliSessionIsMarked(row, "codex-cli", " thread-1 ")).toBe(true);
    expect(cliSessionIsMarked(row, "codex-cli", "thread-2")).toBe(false);
  });

  it("is false with no id, an empty id or no row", () => {
    const row = entry({ cliSessionMarks: { "codex-cli": "thread-1" } });
    expect(cliSessionIsMarked(row, "codex-cli", undefined)).toBe(false);
    expect(cliSessionIsMarked(row, "codex-cli", "  ")).toBe(false);
    expect(cliSessionIsMarked(undefined, "codex-cli", "thread-1")).toBe(false);
    expect(cliSessionIsMarked(entry(), "codex-cli", "thread-1")).toBe(false);
  });

  it("reads each provider's mark on its own", () => {
    const row = entry();
    setCliSessionId(row, "claude-cli", "claude-session", { startedHere: true });
    setCliSessionId(row, "codex-cli", "codex-thread");
    expect(cliSessionIsMarked(row, "claude-cli", "claude-session")).toBe(true);
    expect(cliSessionIsMarked(row, "codex-cli", "codex-thread")).toBe(false);
    // One provider's marked id is not another's.
    expect(cliSessionIsMarked(row, "codex-cli", "claude-session")).toBe(false);

    setCliSessionId(row, "codex-cli", "codex-thread", { startedHere: true });
    expect(row.cliSessionMarks).toEqual({ "claude-cli": "claude-session", "codex-cli": "codex-thread" });
  });
});
