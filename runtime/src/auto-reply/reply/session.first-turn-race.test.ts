/**
 * Messages that arrive before the first turn binds the transcript queue behind
 * it; they are not lost.
 *
 * The 0.3.206 integration-5 probe sent four `chat.send` calls back to back into
 * a brand-new chat. All four were answered `{"runId":..., "status":"started"}`,
 * only the first ever ran, and the other three landed in the transcript at seqs
 * 2, 4 and 6 as `[system] session generation changed before transcript binding
 * (missing -> cb8891c0-...)`, `playerOneSystem.type: "api-error"`, severity
 * `error` -- stored, error-stamped, never answered, with no visible failure to
 * the sender (abnormality 2: silent input loss on a chat's first turn).
 *
 * The mechanism is a first-turn race in the session-init path, not in the run.
 * `initSessionState` point-reads the session entry, sees a key nobody has bound
 * yet, mints a fresh `sessionId` and later asks the store to bind it with
 * `expectedSessionId: null` -- "this key must still be absent". Three callers
 * in the same tick all read absent and all mint a different generation; the
 * first binds, and the store then refuses the other two, which is the exact
 * `missing -> <gen>` sentence the probe read. Nothing downstream ever sees
 * those messages: the steer and follow-up queues that order a mid-run message
 * live past this point, and the throw happens before them.
 *
 * These cases are the probe's recipe at the seam the defect lives in: sends
 * into a fresh key in one tick, all answered, in order, on one generation.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { recordInboundSession } from "../../channels/session.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { MsgContext } from "../templating.js";
import { initSessionState } from "./session.js";

// Perf: session-store locks are exercised elsewhere; these cases race the
// in-process binding, not the lock file.
vi.mock("../../agents/session-write-lock.js", () => ({
  acquireSessionWriteLock: async () => ({ release: async () => {} }),
}));

let suiteRoot = "";
let suiteCase = 0;

beforeAll(async () => {
  suiteRoot = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-first-turn-race-"));
});

afterAll(async () => {
  await fs.rm(suiteRoot, { recursive: true, force: true });
  suiteRoot = "";
  suiteCase = 0;
});

async function makeStorePath(): Promise<string> {
  const root = path.join(suiteRoot, `case-${++suiteCase}`);
  await fs.mkdir(root, { recursive: true });
  return path.join(root, "sessions.json");
}

/** The probe's chat: a dashboard key nothing has ever written. */
function freshSessionKey() {
  return `agent:agent-test-1:probe-int5-b-${suiteCase}`;
}

async function sendAllInOneTick(params: { cfg: PlayerOneConfig; sessionKey: string; messages: readonly string[] }) {
  return await Promise.allSettled(
    params.messages.map((Body) =>
      initSessionState({
        ctx: { Body, SessionKey: params.sessionKey },
        cfg: params.cfg,
        commandAuthorized: true,
      }),
    ),
  );
}

describe("three sends into a brand-new chat in the same tick", () => {
  it("answers all three on one session generation, in order", async () => {
    const storePath = await makeStorePath();
    const cfg = { session: { store: storePath } } as PlayerOneConfig;
    const sessionKey = freshSessionKey();

    const settled = await sendAllInOneTick({ cfg, sessionKey, messages: ["first", "second", "third"] });

    // The probe's reading, inverted: no message is refused.
    const rejected = settled.filter((entry) => entry.status === "rejected");
    expect(rejected.map((entry) => String(entry.reason))).toEqual([]);
    expect(settled).toHaveLength(3);

    const results = settled.map(
      (entry) => (entry as PromiseFulfilledResult<Awaited<ReturnType<typeof initSessionState>>>).value,
    );
    // One chat, one generation: the later sends adopt the generation the first
    // one bound instead of minting a rival and being refused.
    const sessionIds = new Set(results.map((result) => result.sessionId));
    expect(sessionIds.size).toBe(1);
    expect(results.every((result) => result.sessionKey === sessionKey)).toBe(true);

    // In order: the first send opens the chat, the ones queued behind it join it.
    expect(results.map((result) => result.isNewSession)).toEqual([true, false, false]);
  });

  it("binds one transcript file for the chat, not three", async () => {
    const storePath = await makeStorePath();
    const cfg = { session: { store: storePath } } as PlayerOneConfig;
    const sessionKey = freshSessionKey();

    const settled = await sendAllInOneTick({ cfg, sessionKey, messages: ["one", "two", "three"] });

    // Every send has to answer for the file count to mean anything: a refused
    // send contributes no file, so filtering the rejections out would read as
    // "one transcript" on the broken build too.
    expect(settled.map((entry) => entry.status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
    const files = new Set(
      settled.map(
        (entry) =>
          (entry as PromiseFulfilledResult<Awaited<ReturnType<typeof initSessionState>>>).value.sessionEntry
            .sessionFile,
      ),
    );
    expect(files.size).toBe(1);
    expect([...files][0]).toBeTruthy();
  });

  it("still opens a fresh chat when the sends are sequential", async () => {
    // The control: nothing about the ordinary one-message-at-a-time path
    // changes, and a second message still joins the session the first opened.
    const storePath = await makeStorePath();
    const cfg = { session: { store: storePath } } as PlayerOneConfig;
    const sessionKey = freshSessionKey();

    const first = await initSessionState({
      ctx: { Body: "first", SessionKey: sessionKey },
      cfg,
      commandAuthorized: true,
    });
    const second = await initSessionState({
      ctx: { Body: "second", SessionKey: sessionKey },
      cfg,
      commandAuthorized: true,
    });

    expect(first.isNewSession).toBe(true);
    expect(second.isNewSession).toBe(false);
    expect(second.sessionId).toBe(first.sessionId);
  });

  it("does not serialise sends into different chats", async () => {
    // The queue is per chat. Two different keys opening at once must not wait
    // on each other, or one slow chat would hold up every other one.
    const storePath = await makeStorePath();
    const cfg = { session: { store: storePath } } as PlayerOneConfig;
    const keyA = "agent:agent-test-1:probe-int5-a";
    const keyB = "agent:agent-test-1:probe-int5-b";

    const [a, b] = await Promise.all([
      initSessionState({ ctx: { Body: "a", SessionKey: keyA }, cfg, commandAuthorized: true }),
      initSessionState({ ctx: { Body: "b", SessionKey: keyB }, cfg, commandAuthorized: true }),
    ]);

    expect(a.isNewSession).toBe(true);
    expect(b.isNewSession).toBe(true);
    expect(a.sessionId).not.toBe(b.sessionId);
  });
});

describe("the first message of a new group", () => {
  it("opens the chat while its channel is still recording it, as a new chat, and the next message joins it", async () => {
    // How the two writes interleave is the scheduler's, so each group is one more chance for them to meet.
    for (let group = 1; group <= 20; group += 1) {
      const storePath = await makeStorePath();
      const cfg = { session: { store: storePath } } as PlayerOneConfig;
      const sessionKey = `agent:main:telegram:group:-100${group}`;
      const recordErrors: unknown[] = [];
      const receive = async (Body: string, ticks: number) => {
        const ctx: MsgContext = {
          Body,
          SessionKey: sessionKey,
          ChatType: "group",
          Provider: "telegram",
          Surface: "telegram",
          From: `telegram:group:-100${group}`,
          To: `telegram:-100${group}`,
          GroupSubject: "Garden club",
        };
        // As a channel does it for a group: its metadata first, with no last route, then the turn.
        await recordInboundSession({ storePath, sessionKey, ctx, onRecordError: (error) => recordErrors.push(error) });
        for (let tick = 0; tick < ticks; tick += 1) {
          await Promise.resolve();
        }
        return await initSessionState({ ctx, cfg, commandAuthorized: true });
      };

      const first = await receive("hello", group - 1);
      const second = await receive("and again", 0);

      expect(first.isNewSession).toBe(true);
      expect(first.sessionEntry).toMatchObject({ chatType: "group", channel: "telegram", subject: "Garden club" });
      expect(second.isNewSession).toBe(false);
      expect(second.sessionId).toBe(first.sessionId);
      expect(recordErrors).toEqual([]);
    }
  });
});
