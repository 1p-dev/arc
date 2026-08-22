import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * #469: a boot notice on a profile whose main session has never existed.
 *
 * Driven against a real temporary store and transcript directory rather than a
 * mocked session layer. On #546 a mocked test passed while the real path did
 * nothing, because the mock hand-set state the real code never sets; the same
 * risk applies here, where the whole question is whether a session gets
 * created on disk.
 */
const mocks = vi.hoisted(() => ({
  mainSessionKey: "agent:main:main",
}));

vi.mock("../config/sessions/main-session.runtime.js", () => ({
  resolveMainSessionKeyFromConfig: () => mocks.mainSessionKey,
}));

const { appendBootSystemEntry, appendSystemEntry } = await import("./system-entry.js");
const { loadSessionEntry } = await import("./session-utils.js");

describe("appendBootSystemEntry", () => {
  let dir: string;
  let previousConfigPath: string | undefined;

  const notice = (sessionKey: string) => ({
    sessionKey,
    type: "connection-status" as const,
    severity: "error" as const,
    text: "A channel credential failed to resolve at startup.",
    rollupKey: "credential:test",
    idempotencyKey: `credential-degraded:1:test`,
  });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-boot-notice-"));
    previousConfigPath = process.env.OPENCLAW_CONFIG_PATH;
    process.env.OPENCLAW_CONFIG_PATH = path.join(dir, "openclaw.json");
    fs.writeFileSync(process.env.OPENCLAW_CONFIG_PATH, JSON.stringify({ agents: { list: [] } }));
    mocks.mainSessionKey = "agent:main:main";
  });

  afterEach(() => {
    if (previousConfigPath === undefined) delete process.env.OPENCLAW_CONFIG_PATH;
    else process.env.OPENCLAW_CONFIG_PATH = previousConfigPath;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("lands a boot notice on a profile that has never had a main session (#469)", async () => {
    // The state a fresh install is in, and the one where a boot notice matters
    // most: nothing has ever chatted on main, so there is no session entry.
    expect(loadSessionEntry("agent:main:main").entry?.sessionId).toBeUndefined();

    const result = await appendBootSystemEntry(notice("agent:main:main"));

    expect(result.ok).toBe(true);
    const created = loadSessionEntry("agent:main:main").entry;
    expect(typeof created?.sessionId).toBe("string");
    expect(created?.sessionFile).toBeTruthy();
    const transcript = fs.readFileSync(String(created?.sessionFile), "utf-8");
    expect(transcript).toContain("A channel credential failed to resolve at startup.");
  });

  it("refuses a key that is not the configured main session, and creates nothing", async () => {
    // Creating for any unresolvable key would turn a typo or a stale key into a
    // new chat, which is worse than the dropped notice this fixes.
    const strayKey = "agent:main:aa:not-the-main-session";

    const result = await appendBootSystemEntry(notice(strayKey));

    expect(result.ok).toBe(false);
    expect(loadSessionEntry(strayKey).entry?.sessionId).toBeUndefined();
    expect(fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl"))).toEqual([]);
  });

  it("delegates the entry write, adding nothing of its own", async () => {
    // The boot variant ensures the session and then hands off. If it ever grows
    // its own writer, these two stop agreeing and the tree has a twin.
    await appendBootSystemEntry(notice("agent:main:main"));
    const viaBoot = fs.readFileSync(
      String(loadSessionEntry("agent:main:main").entry?.sessionFile),
      "utf-8",
    );

    const direct = appendSystemEntry({
      ...notice("agent:main:main"),
      idempotencyKey: "credential-degraded:2:test",
    });

    expect(direct.ok).toBe(true);
    const both = fs.readFileSync(
      String(loadSessionEntry("agent:main:main").entry?.sessionFile),
      "utf-8",
    );
    const lines = both.trim().split("\n");
    // Same writer, same row shape: the only difference between the two rows is
    // the idempotency key each was given.
    const bootRow = JSON.parse(lines[lines.length - 2] ?? "{}");
    const directRow = JSON.parse(lines[lines.length - 1] ?? "{}");
    expect(Object.keys(bootRow).sort()).toEqual(Object.keys(directRow).sort());
    expect(viaBoot.length).toBeLessThan(both.length);
  });

  it("leaves an existing main session alone", async () => {
    await appendBootSystemEntry(notice("agent:main:main"));
    const first = loadSessionEntry("agent:main:main").entry?.sessionId;

    await appendBootSystemEntry({
      ...notice("agent:main:main"),
      idempotencyKey: "credential-degraded:3:test",
    });

    expect(loadSessionEntry("agent:main:main").entry?.sessionId).toBe(first);
  });
});
