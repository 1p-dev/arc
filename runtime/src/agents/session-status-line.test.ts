import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { onArcChanged, type ArcChangedPayload } from "../arc-live/events.js";
import type { PlayerOneConfig } from "../config/config.js";
import { getSessionEntry } from "../config/sessions.js";
import { MAX_STATUS_LINE_CHARS, parseStatusLine, writeSessionStatusLine } from "./session-status-line.js";

/**
 * A session's own status line (arc): one bounded line, set and cleared only on
 * the session's own row.
 */

const PLANTED = "CONTROL-TOKEN sk-shakedown-NOTAREALSECRET-4c1f9d2e-planted-for-scan";

describe("parseStatusLine", () => {
  it("collapses a multi-line answer into one line", () => {
    expect(parseStatusLine("  running the\n auth tests\t now ")).toEqual({
      ok: true,
      statusLine: "running the auth tests now",
    });
  });

  it.each(["", "   ", "\n\t"])("an empty line %j clears the status line", (raw) => {
    expect(parseStatusLine(raw)).toEqual({ ok: true, statusLine: undefined });
  });

  it("a line past the cap is refused, naming the cap", () => {
    const parsed = parseStatusLine("x".repeat(MAX_STATUS_LINE_CHARS + 1));
    expect(parsed.ok).toBe(false);
    expect(parsed.ok ? "" : parsed.error).toContain(String(MAX_STATUS_LINE_CHARS));
    expect(parseStatusLine("x".repeat(MAX_STATUS_LINE_CHARS)).ok).toBe(true);
  });

  it.each([undefined, null, 42, { text: "hi" }])("a message that is not text (%j) is refused", (raw) => {
    expect(parseStatusLine(raw).ok).toBe(false);
  });

  it("masks a secret-shaped string, since the line crosses into the sessions above", () => {
    const parsed = parseStatusLine(`checking the deploy ${PLANTED}`);
    expect(parsed.ok).toBe(true);
    const line = parsed.ok ? (parsed.statusLine ?? "") : "";
    expect(line).toContain("checking the deploy");
    expect(line).not.toContain(PLANTED);
  });
});

describe("writeSessionStatusLine", () => {
  let tmpDir = "";

  afterEach(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  function storeWith(entries: Record<string, object>): { cfg: PlayerOneConfig; storePath: string } {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-status-line-"));
    const storePath = path.join(tmpDir, "sessions.json");
    fs.writeFileSync(storePath, JSON.stringify(entries, null, 2), "utf-8");
    return { cfg: { session: { store: storePath } } as PlayerOneConfig, storePath };
  }

  it("sets the line on the session's own row and clears it again", async () => {
    const key = "agent:main:subagent:worker";
    const { cfg, storePath } = storeWith({
      [key]: { sessionId: "sid-worker", updatedAt: 1, description: "Fix the login form." },
    });

    expect(await writeSessionStatusLine({ cfg, sessionKey: key, statusLine: "running the auth tests" })).toBe(true);
    expect(getSessionEntry(storePath, key)).toMatchObject({
      statusLine: "running the auth tests",
      description: "Fix the login form.",
    });

    expect(await writeSessionStatusLine({ cfg, sessionKey: key, statusLine: undefined })).toBe(true);
    const cleared = getSessionEntry(storePath, key);
    expect(cleared?.statusLine).toBeUndefined();
    expect(cleared?.description).toBe("Fix the login form.");
  });

  it("creates no row for a session the store does not hold", async () => {
    const { cfg, storePath } = storeWith({});
    const key = "agent:main:subagent:ghost";
    expect(await writeSessionStatusLine({ cfg, sessionKey: key, statusLine: "here" })).toBe(false);
    expect(getSessionEntry(storePath, key)).toBeUndefined();
  });

  it("tells a page showing the arc live when it writes the line, and not when it writes nothing", async () => {
    const key = "agent:main:subagent:worker";
    const { cfg } = storeWith({ [key]: { sessionId: "sid-worker", updatedAt: 1 } });
    const heard: ArcChangedPayload[] = [];
    const off = onArcChanged((change) => heard.push(change));
    try {
      await writeSessionStatusLine({ cfg, sessionKey: key, statusLine: "running the auth tests" });
      await writeSessionStatusLine({ cfg, sessionKey: "agent:main:subagent:ghost", statusLine: "here" });
    } finally {
      off();
    }
    expect(heard).toEqual([{ what: "session", sessionKey: key, reason: "status-line", ts: expect.any(Number) }]);
  });
});
