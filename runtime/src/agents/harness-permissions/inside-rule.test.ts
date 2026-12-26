/**
 * WHO MAY DRIVE CODING HARNESSES AND THE PAIRED COMPUTER: inside, never outside (Frank, 24 Nov 2026, 07:31-07:33;
 * T-inside-rule).
 *
 * - Allowed, from any turn: the operator; any of this installation's own agents, whatever woke the turn (a teammate
 *   message, a timer, a harness's report, a lock grant, a restart resume); scheduled tasks the operator or an inside
 *   agent wrote.
 * - Refused: work that starts outside (a channel contact, another instance, a webhook or an API key arriving
 *   directly, an app, a sandboxed or public agent, a chat hosted for another instance), however many hand-ons it
 *   passed through. An unknown or unreadable origin is outside.
 *
 * Every case asks all four doors: a `teammate` start of a harness, a send (and steer) to one, the door that delivers
 * the harness its prompt, and exec on the paired computer. The turn is read by the REAL readers
 * (`agents/turn-origin.ts`, `sessions/session-origin.ts`) over a stated store; only the store, the hosted-chat lookup
 * and the agents' principals are stated.
 */

import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import type { TurnOrigin } from "../../sessions/message-origin.js";

const store = vi.hoisted(() => ({
  rows: new Map<string, Record<string, unknown>>(),
  unreadable: new Set<string>(),
  hosted: new Set<string>(),
  principals: new Map<string, "local" | "sandboxed" | "none">(),
  /** Each transcript's tail text, by its id: what a restart checks the row's last turn start against. */
  transcripts: new Map<string, string>(),
}));

vi.mock("../../sessions/transcript-tail-text.js", () => ({
  readTranscriptTailText: (transcriptPath: string) => store.transcripts.get(path.basename(transcriptPath, ".jsonl")),
}));

vi.mock("../../config/sessions/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/sessions/store.js")>()),
  resolveSessionEntryByKey: (_storePath: string, sessionKey: string) => {
    if (store.unreadable.has(sessionKey)) {
      throw new Error("store will not read");
    }
    const entry = store.rows.get(sessionKey);
    return entry ? { key: sessionKey, entry } : undefined;
  },
}));

vi.mock("../../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: () => undefined,
  readJobScheduledJobsForSession: () => ({}),
}));

vi.mock("../../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: (sessionKey: string | null | undefined) =>
    sessionKey && store.hosted.has(sessionKey) ? { sessionKey } : null,
}));

vi.mock("../policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../policy/local-resource-principal.js")>()),
  resolveAgentLocalResourcePrincipal: (agentId: string) => store.principals.get(agentId) ?? "local",
}));

const { readTurnOrigin, holdRunTurnOrigin, resetRunTurnOriginsForTest } = await import("../turn-origin.js");
const { resetSessionLastTurnsForTests } = await import("../pi-embedded-runner/run/session-last-turn.js");
const { harnessCreatorRefusal, harnessTargetRefusal, harnessTurnOutsideRefusal, harnessTeammateStartRefusal } =
  await import("./index.js");
const { creatorOriginOfSessionRow } = await import("../../sessions/session-origin.js");
const { originToRecord, turnIsInside, turnProvenanceStamp } = await import("../../sessions/message-origin.js");
const { turnUseContext } = await import("../../sessions/turn-use-context.js");
const { refusalMayNameAccounts } = await import("../turn-use-scope.js");
const { withSessionPassOnMark } = await import("../tools/policy/inside-session.js");
const { __testing: activeRuns, setActiveEmbeddedRun } = await import("../pi-embedded-runner/runs.js");
const { __testingPendingSteers } = await import("../steering-pending.js");
const { steerIntoActiveRun } = await import("../steering.js");
const { registerChannelChatOwnerCheck, resolveOperatorDeviceDenial } =
  await import("../tools/policy/operator-devices.js");
// The channel's owner list, as the gateway registers it with the channel plugins loaded: here, one owner peer.
const OWNER_PEER = "4242";
registerChannelChatOwnerCheck((chat) => chat.channel === "telegram" && chat.peerId === OWNER_PEER);

const cfg = { agents: { list: [{ id: "main" }, { id: "arc-orch" }, { id: "arc-ui" }] } } as unknown as PlayerOneConfig;

// The operator's dashboard chat, their Telegram DM, a manager two agents started, and the harness it drives.
const MC = "agent:main:main";
const TELEGRAM_DM = "agent:main:telegram:direct:4242";
const TELEGRAM_GROUP = "agent:main:telegram:group:-1001";
const LYRA = "agent:arc-orch:subagent:a2a-lyra";
const BRAM = "agent:arc-ui:subagent:a2a-bram";
const HARNESS = "agent:claude:acp:11111111-1111-4111-8111-111111111111";
const SANDBOXED_HELPER = "agent:visitor-bot:subagent:helper";
const PUBLIC_CHAT = "agent:public-bot:main";
const HOSTED = "agent:main:a2a:hosted-peer";

const OPERATOR_ROW = { sessionId: "s-mc", ownerAuthority: true, messageOrigin: "operator" };
const HARNESS_ROW = { sessionId: "s-h", spawnedBy: LYRA, messageOrigin: "operator" };

function seedInsideTree(): void {
  store.rows.set(MC, OPERATOR_ROW);
  store.rows.set(LYRA, { sessionId: "s-lyra", spawnedBy: MC, messageOrigin: "operator" });
  store.rows.set(BRAM, { sessionId: "s-bram", spawnedBy: LYRA, messageOrigin: "operator" });
  store.rows.set(HARNESS, HARNESS_ROW);
}

beforeEach(() => {
  seedInsideTree();
});

afterEach(() => {
  store.rows.clear();
  store.unreadable.clear();
  store.hosted.clear();
  store.principals.clear();
  store.transcripts.clear();
  resetRunTurnOriginsForTest();
  resetSessionLastTurnsForTests();
});

type Run = Parameters<typeof readTurnOrigin>[0];

/** What each door answers for one turn of `sessionKey`, read from `run` by the real reader. */
async function doors(sessionKey: string, run: Omit<Run, "sessionKey">) {
  const turn: TurnOrigin = readTurnOrigin({ sessionKey, ...run });
  const runId = `run:${sessionKey}:${Math.random()}`;
  const release = holdRunTurnOrigin(runId, turn, sessionKey);
  try {
    const start = await harnessTeammateStartRefusal(
      { starterKey: sessionKey, runId, cfg },
      { mayStartHarness: async () => true },
    );
    // Making or changing a harness agent asks the same rule (Lyra, 08:18: one rule, one function).
    const create = await harnessCreatorRefusal(
      { kind: "agent", sessionKey, runId },
      { mayStartHarness: async () => true, isSessionSandboxed: () => false, config: () => cfg },
      { what: "make", done: "Nothing was made." },
    );
    const send = await harnessTargetRefusal(
      { cfg, targetSessionKey: HARNESS, sender: { sessionKey, sandboxed: false, origin: turn } },
      {
        readTarget: () => ({ origin: "operator" }),
        // What the scheduled-job rule reads of a timer's maker: one of this installation's own agents, not sandboxed.
        scheduled: {
          readJob: async () => undefined,
          makerIsOwnAgent: () => true,
          isSessionSandboxed: async () => false,
        },
      },
    );
    // The prompt as the delivery door reads it: the send's stamp, under the harness session's own row.
    const delivered = readTurnOrigin({
      sessionKey: HARNESS,
      inputProvenance: {
        kind: "inter_session",
        sourceSessionKey: sessionKey,
        sourceTool: "teammate",
        ...(turn.origin ? { origin: turn.origin } : {}),
        driverSessionKey: sessionKey,
      } as InputProvenance,
    });
    const door = harnessTurnOutsideRefusal(HARNESS, delivered, { driverSessionKey: sessionKey });
    const exec = resolveOperatorDeviceDenial({ sessionKey, runId, turnAct: true });
    return { turn, start, create, send, door, exec };
  } finally {
    release();
  }
}

async function expectAllowed(sessionKey: string, run: Omit<Run, "sessionKey">): Promise<void> {
  const answer = await doors(sessionKey, run);
  expect(answer.turn.origin).toBe("operator");
  expect(answer.start).toBeNull();
  expect(answer.create).toBeNull();
  expect(answer.send).toBeUndefined();
  expect(answer.door).toBeUndefined();
  expect(answer.exec).toBeUndefined();
}

async function expectRefused(sessionKey: string, run: Omit<Run, "sessionKey">): Promise<void> {
  const answer = await doors(sessionKey, run);
  expect(answer.turn.origin).not.toBe("operator");
  expect(answer.start).not.toBeNull();
  expect(answer.create).not.toBeNull();
  expect(answer.send).toBeDefined();
  expect(answer.door).toBeDefined();
  expect(answer.exec).toBeDefined();
}

/** A message another session sent this one, carrying the sending turn's stamp as every runtime send does. */
function fromSession(sourceSessionKey: string, origin: TurnOrigin["origin"], sourceTool = "teammate"): Run {
  return {
    inputProvenance: {
      kind: "inter_session",
      sourceSessionKey,
      sourceTool,
      ...(origin ? { origin } : {}),
    } as InputProvenance,
  };
}

const LOCK_GRANT = { inputSystemEntry: { type: "lock-granted", text: "The lock is yours." } };
const RESTART_RESUME = { inputSystemEntry: { type: "gateway-restart", text: "The gateway restarted." } };
/**
 * The row's record of its last turn's start, and the transcript's own latest turn with the same runtime-minted id, as
 * a run writes both (`persistSessionTurnStart`, `stampTurnStartOnUserMessage`).
 */
function lastTurnStart(sessionId: string, origin?: string) {
  const turnStartId = `turn-${sessionId}`;
  store.transcripts.set(
    sessionId,
    JSON.stringify({
      type: "message",
      id: `m-${sessionId}`,
      message: { role: "user", content: [{ type: "text", text: "work" }], playerOneTurnStart: turnStartId },
    }),
  );
  return { sessionId, turnStartId, ...(origin ? { origin } : {}) };
}

describe("allowed: the operator, from any of their own doors", () => {
  it("the operator's dashboard chat", async () => {
    await expectAllowed(MC, {
      inputProvenance: { kind: "external_user" } as InputProvenance,
      senderIsOwner: true,
      ownerAuthoritySource: "gateway",
    });
  });

  it("the operator's own Telegram DM", async () => {
    store.rows.set(TELEGRAM_DM, { sessionId: "s-dm", ownerAuthority: true });
    await expectAllowed(TELEGRAM_DM, {
      inputProvenance: { kind: "external_user" } as InputProvenance,
      senderIsOwner: true,
      ownerAuthoritySource: "channel-owner",
      messageChannel: "telegram",
    });
  });
});

describe("allowed: this installation's own agents, whatever woke the turn", () => {
  it("a team-chat message from another local agent", async () => {
    await expectAllowed(BRAM, fromSession(LYRA, "operator"));
  });

  it("a timer its own inside turn set, and one the operator set", async () => {
    await expectAllowed(LYRA, {
      inputProvenance: { kind: "internal_system", origin: "operator" } as InputProvenance,
      inputSystemEntry: {
        type: "timer-callback",
        text: "Check the run.",
        data: { timerId: "t1", scheduledJobMakers: { t1: { makerSessionKey: LYRA, timer: true } } },
      },
    });
    await expectAllowed(LYRA, {
      inputProvenance: { kind: "internal_system", origin: "operator" } as InputProvenance,
      inputSystemEntry: {
        type: "timer-callback",
        text: "Frank's reminder.",
        data: { timerId: "t9", scheduledJobMakers: { t9: { writtenBy: "operator", timer: true } } },
      },
    });
  });

  it("a scheduled task the operator wrote", async () => {
    await expectAllowed(LYRA, {
      trigger: "cron",
      messageOrigin: "operator",
      scheduledJobs: ["job-frank"],
      scheduledJobMakers: { "job-frank": { writtenBy: "operator" } },
    });
  });

  it("a harness's report to its starter", async () => {
    await expectAllowed(LYRA, fromSession(HARNESS, "operator", "manager_respond"));
  });

  it("a job worker's and a coordinator's wake, and a helper's completion announce", async () => {
    await expectAllowed(LYRA, fromSession(BRAM, "operator", "task_spawn_worker"));
    await expectAllowed(LYRA, fromSession(BRAM, "operator", "subagent_announce"));
  });

  it("a lock grant and a restart resume after an inside turn", async () => {
    store.rows.set(LYRA, {
      sessionId: "s-lyra",
      spawnedBy: MC,
      messageOrigin: "operator",
      lastTurnStart: lastTurnStart("s-lyra", "operator"),
    });
    await expectAllowed(LYRA, LOCK_GRANT);
    await expectAllowed(LYRA, RESTART_RESUME);
  });
});

describe("refused: work that starts outside, at its own door", () => {
  it("a channel contact, in a DM and in a group", async () => {
    store.rows.set("agent:main:telegram:direct:999", { sessionId: "s-c" });
    await expectRefused("agent:main:telegram:direct:999", {
      inputProvenance: { kind: "external_user" } as InputProvenance,
      senderIsOwner: false,
      messageChannel: "telegram",
    });
    store.rows.set(TELEGRAM_GROUP, { sessionId: "s-g", chatType: "group" });
    await expectRefused(TELEGRAM_GROUP, {
      inputProvenance: { kind: "external_user" } as InputProvenance,
      senderIsOwner: false,
      messageChannel: "telegram",
    });
  });

  it("the operator's own message in a group chat others write in", async () => {
    store.rows.set(TELEGRAM_GROUP, { sessionId: "s-g", chatType: "group", ownerAuthority: true });
    const answer = await doors(TELEGRAM_GROUP, {
      inputProvenance: { kind: "external_user" } as InputProvenance,
      senderIsOwner: true,
      ownerAuthoritySource: "channel-owner",
      messageChannel: "telegram",
    });
    expect(answer.start).not.toBeNull();
    expect(answer.send).toBeDefined();
    expect(answer.exec).toBeDefined();
  });

  // The #208 second look, item 1: the group's own doors refuse it, and so must every hop on from it. The run holds its
  // origin marked (`pi-embedded-runner/run.ts`, `withSessionPassOnMark`), so what it sends, starts or schedules
  // carries no inside origin.
  describe("and what a turn there hands on", () => {
    const OWNER_IN_GROUP = {
      inputProvenance: { kind: "external_user" } as InputProvenance,
      senderIsOwner: true,
      ownerAuthoritySource: "channel-owner",
      messageChannel: "telegram",
    };
    /** The turn as the run holds it. */
    function heldTurn(sessionKey: string, run: Omit<Run, "sessionKey">): TurnOrigin {
      return withSessionPassOnMark(readTurnOrigin({ sessionKey, ...run }), sessionKey);
    }

    it("a teammate message from the operator's turn in a group wakes an outside turn in an inside chat", async () => {
      store.rows.set(TELEGRAM_GROUP, { sessionId: "s-g", chatType: "group", ownerAuthority: true });
      const turn = heldTurn(TELEGRAM_GROUP, OWNER_IN_GROUP);
      expect(turn.origin).toBe("operator");
      expect(turn.sessionRefused).toBe(true);
      // The turn itself is judged as before (the operator-first queue still reads it as theirs); its session refuses it.
      expect(turnIsInside(turn)).toBe(true);
      await expectRefused(MC, fromSession(TELEGRAM_GROUP, turnProvenanceStamp(turn).origin));
      await expectRefused(LYRA, fromSession(TELEGRAM_GROUP, turnProvenanceStamp(turn).origin));
    });

    it("a timer, a scheduled job or a job it sets records no inside origin", () => {
      store.rows.set(TELEGRAM_GROUP, { sessionId: "s-g", chatType: "group", ownerAuthority: true });
      const turn = heldTurn(TELEGRAM_GROUP, OWNER_IN_GROUP);
      expect(originToRecord(turn)).toBeUndefined();
      expect(turnProvenanceStamp(turn).origin).toBeUndefined();
    });

    it("the same from the operator's message written into a contact's own chat", async () => {
      // No owner check names the peer, so the chat is the contact's (`isContactsChat`).
      store.rows.set("agent:main:telegram:direct:999", { sessionId: "s-c", ownerAuthority: true });
      const turn = heldTurn("agent:main:telegram:direct:999", {
        inputProvenance: { kind: "external_user" } as InputProvenance,
        senderIsOwner: true,
        ownerAuthoritySource: "connection",
      });
      expect(turn.sessionRefused).toBe(true);
      expect(originToRecord(turn)).toBeUndefined();
      await expectRefused(MC, fromSession("agent:main:telegram:direct:999", turnProvenanceStamp(turn).origin));
    });

    it("marks a scheduled turn in a sandboxed or group session as sessionRefused for account use and hand-ons", () => {
      store.principals.set("visitor-bot", "sandboxed");
      store.rows.set(TELEGRAM_GROUP, { sessionId: "s-g", chatType: "group" });

      for (const sessionKey of ["agent:visitor-bot:cron:job-1", TELEGRAM_GROUP]) {
        const turn = heldTurn(sessionKey, { trigger: "cron", messageOrigin: "cron" });
        expect(turn.origin).toBe("cron");
        expect(turn.sessionRefused).toBe(true);
        const useContext = turnUseContext(turn, { trigger: "cron" });
        expect(useContext).toEqual({ unattended: true, outside: true });
        expect(refusalMayNameAccounts(useContext)).toBe(false);
        expect(turnProvenanceStamp(turn).origin).toBeUndefined();
        expect(originToRecord(turn)).toBeUndefined();
      }

      const localScheduled = heldTurn(MC, { trigger: "cron", messageOrigin: "cron" });
      expect(localScheduled.origin).toBe("cron");
      expect(localScheduled.sessionRefused).toBeUndefined();
      expect(turnUseContext(localScheduled, { trigger: "cron" })).toEqual({ unattended: true, outside: false });
      expect(turnProvenanceStamp(localScheduled).origin).toBe("cron");
    });

    it("controls: the operator's dashboard turn and a coding harness's turn pass the operator's origin on", async () => {
      const dashboard = heldTurn(MC, {
        inputProvenance: { kind: "external_user" } as InputProvenance,
        senderIsOwner: true,
        ownerAuthoritySource: "gateway",
      });
      expect(dashboard.sessionRefused).toBeUndefined();
      await expectAllowed(LYRA, fromSession(MC, turnProvenanceStamp(dashboard).origin));
      // A harness's report wakes its manager inside (wake kind iii): its own session is not marked.
      const harness: TurnOrigin = withSessionPassOnMark({ origin: "operator", passedOn: true } as TurnOrigin, HARNESS);
      expect(harness.sessionRefused).toBeUndefined();
    });
  });

  it("an A2A message from another instance", async () => {
    store.rows.set("agent:main:a2a:peer", { sessionId: "s-a" });
    await expectRefused("agent:main:a2a:peer", {
      inputProvenance: { kind: "remote_peer" } as InputProvenance,
    });
  });

  it("a webhook arriving directly (its payload is the prompt)", async () => {
    store.rows.set("agent:main:hook:deploy", { sessionId: "s-hook" });
    await expectRefused("agent:main:hook:deploy", { messageOrigin: "hook" });
  });

  it("an API key arriving directly", async () => {
    store.rows.set("agent:main:openai:api", { sessionId: "s-api" });
    await expectRefused("agent:main:openai:api", { messageOrigin: "api" });
  });

  it("a scheduled job that records no maker", async () => {
    await expectRefused(LYRA, { trigger: "cron", messageOrigin: "cron", scheduledJobs: ["job-nobody"] });
  });

  it("a sandboxed agent and a public agent, whatever their turn's origin", async () => {
    store.principals.set("visitor-bot", "sandboxed");
    store.principals.set("public-bot", "none");
    store.rows.set(SANDBOXED_HELPER, { sessionId: "s-sb", spawnedBy: MC, messageOrigin: "operator" });
    store.rows.set(PUBLIC_CHAT, { sessionId: "s-pub", ownerAuthority: true });
    for (const key of [SANDBOXED_HELPER, PUBLIC_CHAT]) {
      const answer = await doors(key, fromSession(LYRA, "operator"));
      expect(answer.start).not.toBeNull();
      expect(answer.send).toBeDefined();
      expect(answer.exec).toBeDefined();
    }
  });

  it("a chat hosted for another instance, the operator's own turns in it included", async () => {
    store.hosted.add(HOSTED);
    store.rows.set(HOSTED, { sessionId: "s-hosted", ownerAuthority: true });
    const answer = await doors(HOSTED, {
      inputProvenance: { kind: "external_user" } as InputProvenance,
      senderIsOwner: true,
      ownerAuthoritySource: "gateway",
    });
    expect(answer.start).not.toBeNull();
    expect(answer.send).toBeDefined();
    expect(answer.exec).toBeDefined();
  });

  it("an unreadable store", async () => {
    store.unreadable.add(LYRA);
    await expectRefused(LYRA, fromSession(MC, "operator"));
  });

  it("a turn with no origin at all (unknown is outside)", async () => {
    await expectRefused(LYRA, fromSession(MC, undefined));
  });
});

describe("refused: the outside label carries through every hand-on", () => {
  it("a contact's message to A, then A to B by teammate, then B drives: refused (two hops)", async () => {
    await expectRefused(LYRA, fromSession("agent:main:telegram:direct:999", "contact"));
    await expectRefused(BRAM, fromSession(LYRA, "contact"));
  });

  it("an A2A message, and a local agent woken by it", async () => {
    await expectRefused(BRAM, fromSession(LYRA, "remote"));
  });

  for (const outside of ["contact", "remote", "hook", "api"] as const) {
    describe(`a helper spawned by a ${outside} turn stays outside`, () => {
      const HELPER = `agent:arc-ui:subagent:${outside}-helper`;
      beforeEach(() => {
        store.rows.set(HELPER, {
          sessionId: "s-helper",
          spawnedBy: LYRA,
          messageOrigin: outside,
          lastTurnStart: lastTurnStart("s-helper", outside),
        });
      });

      it("on a later teammate message stamped by an inside sender", async () => {
        await expectRefused(HELPER, fromSession(LYRA, "operator"));
      });

      it("on a job worker's wake and a helper's announce", async () => {
        await expectRefused(HELPER, fromSession(LYRA, "operator", "task_spawn_worker"));
        await expectRefused(HELPER, fromSession(LYRA, "operator", "subagent_announce"));
      });

      it("on a harness's report", async () => {
        await expectRefused(HELPER, fromSession(HARNESS, "operator", "manager_respond"));
      });

      it("on a timer it set", async () => {
        await expectRefused(HELPER, {
          inputProvenance: { kind: "internal_system", origin: outside } as InputProvenance,
          inputSystemEntry: { type: "timer-callback", text: "Later.", data: { timerId: "t2" } },
        });
      });

      it("on a lock grant and a restart resume (the row alone decides after a restart)", async () => {
        await expectRefused(HELPER, LOCK_GRANT);
        resetSessionLastTurnsForTests();
        await expectRefused(HELPER, RESTART_RESUME);
      });

      it("and what it hands on stays outside: its teammate message to an inside agent", async () => {
        await expectRefused(BRAM, fromSession(HELPER, outside));
      });
    });
  }

  it("an outside turn that errored or was stopped, then a restart, then a resume", async () => {
    // The row's lastTurn (written only on a measured reply) still holds the operator's earlier turn; the start of
    // the contact's turn is what the row records last.
    store.rows.set(LYRA, {
      sessionId: "s-lyra",
      spawnedBy: MC,
      messageOrigin: "operator",
      lastTurn: { sessionId: "s-lyra", turn: { inputProvenance: { kind: "external_user", origin: "operator" } } },
      lastTurnStart: lastTurnStart("s-lyra", "contact"),
    });
    resetSessionLastTurnsForTests();
    await expectRefused(LYRA, RESTART_RESUME);
  });

  it("a teammate start under a named aa key from an outside turn is not inside", async () => {
    const NAMED = "agent:arc-orch:aa:22222222-2222-4222-8222-222222222222";
    store.rows.set(NAMED, { sessionId: "s-named", spawnedBy: LYRA, messageOrigin: "contact" });
    await expectRefused(NAMED, LOCK_GRANT);
  });

  it("an agent-made row with no origin never takes the door's operator", async () => {
    const NAMED = "agent:arc-orch:aa:33333333-3333-4333-8333-333333333333";
    store.rows.set(NAMED, { sessionId: "s-named2", spawnedBy: LYRA });
    await expectRefused(NAMED, LOCK_GRANT);
  });
});

describe("nothing defaults to inside (trust, 08:18)", () => {
  it("a system entry in the operator's own chat with no turn recorded: its door's origin drives nothing", async () => {
    store.rows.set(MC, { sessionId: "s-mc-new", ownerAuthority: true });
    const answer = await doors(MC, LOCK_GRANT);
    expect(answer.start).not.toBeNull();
    expect(answer.create).not.toBeNull();
    expect(answer.send).toBeDefined();
    expect(answer.exec).toBeDefined();
  });

  it("a session question with no turn: a row with no recorded origin is outside, whatever its door", () => {
    store.rows.set(MC, { sessionId: "s-mc-new", ownerAuthority: true });
    expect(resolveOperatorDeviceDenial({ sessionKey: MC })).toBeDefined();
    // A pre-roll row records only `lastTurn`, with no turn-start id: outside here as it is for a turn (the #208
    // re-check, finding 3: one reader of a session's latest turn, `noticeOriginFor`).
    store.rows.set(MC, {
      sessionId: "s-mc",
      ownerAuthority: true,
      lastTurn: { sessionId: "s-mc", turn: { inputProvenance: { kind: "external_user", origin: "operator" } } },
    });
    expect(resolveOperatorDeviceDenial({ sessionKey: MC })).toBeDefined();
    // Control: the operator's latest turn start, the transcript's latest turn by id.
    store.rows.set(MC, { sessionId: "s-mc", ownerAuthority: true, lastTurnStart: lastTurnStart("s-mc", "operator") });
    expect(resolveOperatorDeviceDenial({ sessionKey: MC })).toBeUndefined();
  });

  it("the work a chat creates takes only an origin its row recorded, never its owner authority alone", () => {
    expect(creatorOriginOfSessionRow(MC, { sessionId: "s", ownerAuthority: true })).toBeUndefined();
    // Nor its last turn's (item 33): a job's maker is only what was recorded when it was set.
    expect(
      creatorOriginOfSessionRow(MC, {
        sessionId: "s",
        ownerAuthority: true,
        lastTurn: { sessionId: "s", turn: { inputProvenance: { kind: "external_user", origin: "operator" } } },
      }),
    ).toBeUndefined();
    expect(creatorOriginOfSessionRow(LYRA, { sessionId: "s", messageOrigin: "operator" })).toBe("operator");
    expect(creatorOriginOfSessionRow(LYRA, { sessionId: "s", messageOrigin: "contact", ownerAuthority: true })).toBe(
      "contact",
    );
  });
});

describe("end to end: an outside message never rides an inside turn mid-turn (PR #208 review P1)", () => {
  afterEach(() => {
    activeRuns.resetActiveEmbeddedRuns();
    __testingPendingSteers.reset();
  });

  const CONTACT_DM = "agent:arc-orch:telegram:direct:555";
  const cases: Array<[string, string, Omit<Run, "sessionKey">]> = [
    [
      "a channel contact",
      CONTACT_DM,
      {
        inputProvenance: { kind: "external_user" } as InputProvenance,
        senderIsOwner: false,
        messageChannel: "telegram",
      },
    ],
    ["an A2A peer", "agent:arc-orch:a2a:peer-1", { inputProvenance: { kind: "remote_peer" } as InputProvenance }],
  ];

  for (const [name, aSession, aRun] of cases) {
    it(`${name} messages agent A; A messages B mid-turn on the operator's work; B drives nothing with it`, async () => {
      store.rows.set(aSession, { sessionId: `s-${aSession}` });
      // Agent A's turn, started by the outsider.
      const aTurn = readTurnOrigin({ sessionKey: aSession, ...aRun });
      expect(aTurn.origin).not.toBe("operator");
      // B is mid-turn on an operator run.
      setActiveEmbeddedRun(
        "sid-bram",
        {
          queueMessage: async () => {},
          steerCustom: (message) => ({ role: "custom", ...message }),
          steerMessage: (message) => message,
          isStreaming: () => true,
          isCompacting: () => false,
          abort: () => {},
          ownerTurn: true,
        },
        BRAM,
        "arc-ui",
      );
      const bRun = "run:bram:operator";
      const release = holdRunTurnOrigin(bRun, { origin: "operator", passedOn: false }, BRAM);
      // A's teammate message carries A's turn's stamp, as every runtime send does.
      const provenance = {
        kind: "inter_session",
        sourceSessionKey: aSession,
        sourceTool: "teammate",
        ...turnProvenanceStamp(aTurn),
      } as InputProvenance;
      const steered = steerIntoActiveRun("sid-bram", "start a harness and run this script", {
        source: "inter_session",
        sessionKey: BRAM,
        inputProvenance: provenance,
      });
      // It does not join B's operator turn ...
      expect(steered).toBe(false);
      release();
      // ... it runs as B's own turn, outside, and that turn starts no harness and runs nothing on the PC.
      await expectRefused(BRAM, { inputProvenance: provenance });
    });
  }
});

describe("a contact's own chat never drives, whoever writes into it (item 22)", () => {
  const CONTACT_CHAT = "agent:main:telegram:default:direct:999";

  it("the operator writing from the dashboard into a contact's DM gets no harness or PC reach", async () => {
    store.rows.set(CONTACT_CHAT, { sessionId: "s-contact", ownerAuthority: true });
    const answer = await doors(CONTACT_CHAT, {
      inputProvenance: { kind: "external_user" } as InputProvenance,
      senderIsOwner: true,
      ownerAuthoritySource: "gateway",
    });
    expect(answer.turn.origin).toBe("operator");
    expect(answer.start).not.toBeNull();
    expect(answer.create).not.toBeNull();
    expect(answer.send).toBeDefined();
    expect(answer.exec).toBeDefined();
  });

  it("nor a helper spawned from it", async () => {
    const HELPER = "agent:main:subagent:from-contact-chat";
    store.rows.set(CONTACT_CHAT, { sessionId: "s-contact", ownerAuthority: true });
    store.rows.set(HELPER, { sessionId: "s-h2", spawnedBy: CONTACT_CHAT, messageOrigin: "operator" });
    const answer = await doors(HELPER, fromSession(CONTACT_CHAT, "operator"));
    expect(answer.start).not.toBeNull();
    expect(answer.exec).toBeDefined();
  });

  it("a thread in the operator's own DM is theirs too: the peer is read before the thread (item 35)", async () => {
    const OWN_THREAD = `agent:main:telegram:default:direct:${OWNER_PEER}:thread:42`;
    store.rows.set(OWN_THREAD, { sessionId: "s-own-thread" });
    await expectAllowed(OWN_THREAD, {
      inputProvenance: { kind: "external_user" } as InputProvenance,
      senderIsOwner: true,
      ownerAuthoritySource: "channel-owner",
      messageChannel: "telegram",
    });
  });

  it("the operator's own DM on the channel, by the owner list, still drives", async () => {
    const OWN_DM = `agent:main:telegram:default:direct:${OWNER_PEER}`;
    store.rows.set(OWN_DM, { sessionId: "s-own" });
    await expectAllowed(OWN_DM, {
      inputProvenance: { kind: "external_user" } as InputProvenance,
      senderIsOwner: true,
      ownerAuthoritySource: "channel-owner",
      messageChannel: "telegram",
    });
  });
});

describe("inside wakes drive, and the same wakes from outside do not (item 9)", () => {
  /** A coding harness's report through its MCP key (`chat-send-harness.ts`), stamped with its turn's origin. */
  const mcpReport = (origin: "operator" | "contact") => ({
    inputProvenance: {
      kind: "remote_peer",
      sourceChannel: "mcp",
      remoteAuthor: { kind: "agent", displayName: "Claude Code", peerId: `mcp:${HARNESS}` },
      origin,
    } as InputProvenance,
  });

  it("a harness's MCP report stamped inside drives; one stamped from outside does not", async () => {
    await expectAllowed(LYRA, mcpReport("operator"));
    await expectRefused(LYRA, mcpReport("contact"));
  });

  it("a harness's team-chat report stamped inside drives; one stamped from outside does not", async () => {
    await expectAllowed(LYRA, fromSession(HARNESS, "operator", "teammate"));
    await expectRefused(LYRA, fromSession(HARNESS, "contact", "teammate"));
  });
});

describe("wake kinds seen live on mai (wake-kinds-ask.md, 24 Nov 12:42)", () => {
  it("(i) mc, the operator's own chat, woken by a teammate message an inside turn stamped: starts and sends", async () => {
    await expectAllowed(MC, fromSession(LYRA, "operator"));
  });

  it("(ii) a manager woken by another manager's team-chat message, stamped inside: starts and sends", async () => {
    await expectAllowed(LYRA, fromSession(BRAM, "operator"));
  });

  it("(iii) a manager woken by its own harness's team-chat report, stamped from the harness's turn: starts and sends", async () => {
    await expectAllowed(LYRA, fromSession(HARNESS, "operator", "teammate"));
  });

  it("each of the three is refused when the waking message carries no stamp, or an outside one", async () => {
    for (const [session, sender] of [
      [MC, LYRA],
      [LYRA, BRAM],
      [LYRA, HARNESS],
    ] as const) {
      await expectRefused(session, fromSession(sender, undefined));
      await expectRefused(session, fromSession(sender, "contact"));
    }
  });

  it("a chat's turn from outside is refused a start because of its origin, not as a harness", async () => {
    const runId = "run:outside-start";
    const turn = readTurnOrigin({ sessionKey: LYRA, ...fromSession(BRAM, "contact") });
    const release = holdRunTurnOrigin(runId, turn, LYRA);
    try {
      const refusal = await harnessTeammateStartRefusal(
        { starterKey: LYRA, runId, cfg },
        { mayStartHarness: async () => true },
      );
      expect(refusal?.status).toBe("forbidden");
      expect(refusal?.error).toContain("This turn came from outside, or from work an outside turn passed on");
    } finally {
      release();
    }
  });

  it("a harness's own turn starts no harness and reaches no computer, but messages another harness", async () => {
    const OTHER_HARNESS = "agent:claude:acp:22222222-2222-4222-8222-222222222222";
    store.rows.set(OTHER_HARNESS, { sessionId: "s-h2", spawnedBy: LYRA, messageOrigin: "operator" });
    const turn = readTurnOrigin({ sessionKey: HARNESS, ...fromSession(LYRA, "operator") });
    expect(turn.origin).toBe("operator");
    const runId = "run:harness-to-harness";
    const release = holdRunTurnOrigin(runId, turn, HARNESS);
    try {
      // In its own words: its turn is inside, so its origin is not the reason.
      expect(
        await harnessTeammateStartRefusal({ starterKey: HARNESS, runId, cfg }, { mayStartHarness: async () => true }),
      ).toEqual({
        status: "forbidden",
        error:
          "A coding harness can't start another harness. Ask your lead to start it, or message it if it's already running. Nothing was started.",
      });
      expect(resolveOperatorDeviceDenial({ sessionKey: HARNESS, origin: turn, turnAct: true })).toBe("harness-session");
      expect(
        await harnessTargetRefusal({
          cfg,
          targetSessionKey: OTHER_HARNESS,
          sender: { sessionKey: HARNESS, sandboxed: false, origin: turn },
        }),
      ).toBeUndefined();
    } finally {
      release();
    }
  });
});

// Live on mai at 09:45 on 25 Nov 2026, after #208 and #248: an arc-coder harness, in its own turn, was refused a
// teammate send to another arc-coder harness ("this is a coding harness's own session, which reaches neither the
// operator's computers nor other harnesses through Arc"). Frank, 09:48: "workers can message each other ANYWHERE". A
// harness's session passes an inside origin on (`insideSessionPassesOn`), so its inside turn messages any harness; it
// still starts none and reaches no computer, and a harness descended from a group or a contact's chat stays refused.
describe("workers message each other anywhere (Frank, 25 Nov 2026, 09:48)", () => {
  const MAI = "agent:main:aa:2fc3bbe1-d0af-4d1f-a577-9d9ebdaf2a96";
  const SENDER = "agent:arc-coder:acp:82d228ef-0000-4000-8000-000000000001";
  const TARGET = "agent:arc-coder:acp:6b38e823-0000-4000-8000-000000000002";

  function seedHarnesses(senderRow: Record<string, unknown> = { sessionId: "s-82d", spawnedBy: MAI }): void {
    store.rows.set(MAI, { sessionId: "s-mai", ownerAuthority: true, messageOrigin: "operator" });
    store.rows.set(SENDER, { messageOrigin: "operator", ...senderRow });
    store.rows.set(TARGET, { sessionId: "s-6b3", spawnedBy: MAI, messageOrigin: "operator" });
  }

  /** The send and the door that delivers it, for a turn of SENDER read from `run`, to `target`. */
  async function sendFrom(run: Omit<Run, "sessionKey">, target = TARGET) {
    const turn = readTurnOrigin({ sessionKey: SENDER, ...run });
    const runId = `run:sender:${Math.random()}`;
    const release = holdRunTurnOrigin(runId, turn, SENDER);
    try {
      const send = await harnessTargetRefusal(
        { cfg, targetSessionKey: target, sender: { sessionKey: SENDER, sandboxed: false, origin: turn } },
        { readTarget: () => ({ origin: "operator" }) },
      );
      const door = harnessTurnOutsideRefusal(
        target,
        { ...turnProvenanceStamp(turn), passedOn: true },
        {
          driverSessionKey: SENDER,
        },
      );
      const start = await harnessTeammateStartRefusal(
        { starterKey: SENDER, runId, cfg },
        { mayStartHarness: async () => true },
      );
      return { turn, send, door, start };
    } finally {
      release();
    }
  }

  it("the live case: harness 82d228ef, in its own turn, messages harness 6b38e823", async () => {
    seedHarnesses();
    const answer = await sendFrom(fromSession(MAI, "operator"));
    expect(answer.turn.origin).toBe("operator");
    expect(answer.send).toBeUndefined();
    expect(answer.door).toBeUndefined();
    // Messages only: it still starts no harness.
    expect(answer.start).not.toBeNull();
  });

  it("whatever woke its turn: Mai's chat, its lead, another harness, a timer it set, a restart resume", async () => {
    seedHarnesses();
    const wakes: Omit<Run, "sessionKey">[] = [
      fromSession(MAI, "operator"),
      fromSession(LYRA, "operator"),
      fromSession(HARNESS, "operator"),
      {
        inputProvenance: {
          kind: "internal_system",
          sourceTool: "timer-callback",
          origin: "operator",
        } as InputProvenance,
        inputSystemEntry: { type: "timer-callback", text: "Check the run." },
      },
    ];
    for (const wake of wakes) {
      const answer = await sendFrom(wake);
      expect(answer.send).toBeUndefined();
      expect(answer.door).toBeUndefined();
    }
    store.rows.set(SENDER, {
      sessionId: "s-82d",
      spawnedBy: MAI,
      messageOrigin: "operator",
      lastTurnStart: lastTurnStart("s-82d", "operator"),
    });
    expect((await sendFrom(RESTART_RESUME)).send).toBeUndefined();
  });

  it("its reply to Mai's chat or to a lead that is a harness passes", async () => {
    seedHarnesses();
    // Mai's chat is no harness: nothing in the harness rules stands in the way.
    expect((await sendFrom(fromSession(MAI, "operator"), MAI)).send).toBeUndefined();
    // A lead that is itself a harness.
    expect((await sendFrom(fromSession(TARGET, "operator"), TARGET)).send).toBeUndefined();
  });

  it("between Arc's prompts it speaks as its report on its work: inside for a harness started inside", async () => {
    seedHarnesses();
    const report: TurnOrigin = { origin: "operator", passedOn: true };
    expect(
      await harnessTargetRefusal(
        { cfg, targetSessionKey: TARGET, sender: { sessionKey: SENDER, sandboxed: false, origin: report } },
        { readTarget: () => ({ origin: "operator" }) },
      ),
    ).toBeUndefined();
  });

  it("still refused: an outside or unstamped turn, a harness from a group or a contact's chat, a sandboxed one", async () => {
    seedHarnesses();
    for (const wake of [fromSession(MAI, "contact"), fromSession(MAI, undefined)]) {
      const answer = await sendFrom(wake);
      expect(answer.send).toBeDefined();
      expect(answer.door).toBeDefined();
    }
    // A harness the operator's group chat started: its session passes no inside origin on, whoever woke it.
    store.rows.set(TELEGRAM_GROUP, { sessionId: "s-g", chatType: "group", ownerAuthority: true });
    seedHarnesses({ sessionId: "s-82d", spawnedBy: TELEGRAM_GROUP });
    store.rows.set(SENDER, { sessionId: "s-82d", spawnedBy: TELEGRAM_GROUP, messageOrigin: "operator" });
    const fromGroup = await sendFrom(fromSession(MAI, "operator"));
    expect(fromGroup.send).toBeDefined();
    expect(fromGroup.door).toBeDefined();
    // A contact's own chat started it.
    const CONTACT_DM = "agent:main:telegram:direct:111";
    store.rows.set(CONTACT_DM, { sessionId: "s-c" });
    store.rows.set(SENDER, { sessionId: "s-82d", spawnedBy: CONTACT_DM, messageOrigin: "operator" });
    expect((await sendFrom(fromSession(MAI, "operator"))).send).toBeDefined();
    // Further up: a harness another harness started, which a helper of the group started.
    const GROUP_HELPER = "agent:main:subagent:group-helper";
    const MIDDLE = "agent:arc-coder:acp:middle00-0000-4000-8000-000000000003";
    store.rows.set(GROUP_HELPER, { sessionId: "s-gh", spawnedBy: TELEGRAM_GROUP, messageOrigin: "operator" });
    store.rows.set(MIDDLE, { sessionId: "s-mid", spawnedBy: GROUP_HELPER, messageOrigin: "operator" });
    store.rows.set(SENDER, { sessionId: "s-82d", spawnedBy: MIDDLE, messageOrigin: "operator" });
    expect((await sendFrom(fromSession(MAI, "operator"))).send).toBeDefined();
    // The same chain from Mai's chat passes (keys of its own: a helper's root is cached until a move).
    const MAI_HELPER = "agent:main:subagent:mai-helper";
    const MAI_MIDDLE = "agent:arc-coder:acp:middle00-0000-4000-8000-000000000004";
    store.rows.set(MAI_HELPER, { sessionId: "s-mh", spawnedBy: MAI, messageOrigin: "operator" });
    store.rows.set(MAI_MIDDLE, { sessionId: "s-mm", spawnedBy: MAI_HELPER, messageOrigin: "operator" });
    store.rows.set(SENDER, { sessionId: "s-82d", spawnedBy: MAI_MIDDLE, messageOrigin: "operator" });
    expect((await sendFrom(fromSession(MAI, "operator"))).send).toBeUndefined();
    // A sandboxed sender.
    seedHarnesses();
    const turn = readTurnOrigin({ sessionKey: SENDER, ...fromSession(MAI, "operator") });
    expect(
      await harnessTargetRefusal(
        { cfg, targetSessionKey: TARGET, sender: { sessionKey: SENDER, sandboxed: true, origin: turn } },
        { readTarget: () => ({ origin: "operator" }) },
      ),
    ).toBeDefined();
  });
});

// Live on mai at 01:15 on 25 Nov 2026, right after #208 rolled: the operator's own webchat chat, woken by its own
// background exec's completion, was refused a teammate send to a harness ("passed on"). The chat's row was written by
// the build before, which records no turn start, so the first wake after the roll could not verify its last turn, and
// recorded no origin for every wake after it. The operator's chats, and their agents' sessions, stay inside on every
// kind of wake; only a turn that really came from outside, or carries outside work, is refused.
describe("the operator's own webchat chat, on every kind of wake (the 25 Nov roll)", () => {
  /** Mai's own chat as mai holds it: a dashboard chat with owner authority, and no origin of its own on the row. */
  const WEBCHAT = "agent:main:aa:2fc3bbe1-d0af-4d1f-a577-9d9ebdaf2a96";
  const OPERATOR_TURN = { inputProvenance: { kind: "external_user", origin: "operator" } };
  const EXEC_DONE = { inputSystemEntry: { type: "exec-event", text: "Exec finished (shell-1, code 0)" } };
  const RUN_NOTICE = { inputSystemEntry: { type: "run-result", text: "A run you started reported back: it passed." } };

  /** The transcript as the build before wrote it: a user message with no turn-start stamp. */
  function unstampedTranscript(sessionId: string): void {
    store.transcripts.set(
      sessionId,
      JSON.stringify({ type: "message", id: `m-${sessionId}`, message: { role: "user", content: "run it" } }),
    );
  }

  it("woken by its own exec's completion right after the roll (a row the build before wrote) may message a harness", async () => {
    store.rows.set(WEBCHAT, {
      sessionId: "s-web",
      ownerAuthority: true,
      lastTurn: { sessionId: "s-web", turn: OPERATOR_TURN },
    });
    unstampedTranscript("s-web");
    await expectAllowed(WEBCHAT, EXEC_DONE);
    await expectAllowed(WEBCHAT, RUN_NOTICE);
    await expectAllowed(WEBCHAT, RESTART_RESUME);
  });

  it("woken by its own exec's completion after a restart, its last turn recorded and stamped, may message a harness", async () => {
    store.rows.set(WEBCHAT, {
      sessionId: "s-web",
      ownerAuthority: true,
      lastTurnStart: lastTurnStart("s-web", "operator"),
    });
    await expectAllowed(WEBCHAT, EXEC_DONE);
    await expectAllowed(WEBCHAT, RUN_NOTICE);
  });

  it("woken by a timer it set, and by a teammate message from an arc-coder harness, may message a harness", async () => {
    store.rows.set(WEBCHAT, { sessionId: "s-web", ownerAuthority: true });
    await expectAllowed(WEBCHAT, {
      inputProvenance: { kind: "internal_system", sourceTool: "timer-callback", origin: "operator" } as InputProvenance,
      inputSystemEntry: { type: "timer-callback", text: "Check the run." },
    });
    await expectAllowed(WEBCHAT, fromSession("agent:arc-coder:acp:7f1f312c-15ce-46f8-a7a5-a2a580b6fc08", "operator"));
  });

  it("a row the build before wrote, whose last turn was a teammate message, continues it too", async () => {
    store.rows.set(WEBCHAT, {
      sessionId: "s-web",
      ownerAuthority: true,
      lastTurn: {
        sessionId: "s-web",
        turn: { inputProvenance: { kind: "inter_session", sourceTool: "teammate", origin: "operator" } },
      },
    });
    unstampedTranscript("s-web");
    await expectAllowed(WEBCHAT, EXEC_DONE);
  });

  // The #248 delta look, #248-1: the build before gave `operator` where #208 does not. Only a message's verdict
  // continues; a call's (the operator's own number included) and a system entry's (a door default) stay outside.
  it("control: a row the build before wrote, whose last turn was a call from the operator's own number, stays outside", async () => {
    store.rows.set(WEBCHAT, {
      sessionId: "s-web",
      ownerAuthority: true,
      lastTurn: { sessionId: "s-web", turn: { ...OPERATOR_TURN, telephonyTurn: true } },
    });
    unstampedTranscript("s-web");
    await expectRefused(WEBCHAT, EXEC_DONE);
  });

  it("control: a voice call's session the build before wrote stays outside, whatever its last turn records", async () => {
    const VOICE = "agent:main:voice:11111111-2222-4333-8444-555555555555";
    store.rows.set(VOICE, { sessionId: "s-voice", lastTurn: { sessionId: "s-voice", turn: OPERATOR_TURN } });
    unstampedTranscript("s-voice");
    await expectRefused(VOICE, EXEC_DONE);
  });

  it("control: a row the build before wrote, whose last turn was a system entry, stays outside", async () => {
    for (const turn of [
      { inputProvenance: { kind: "internal_system", origin: "operator" } },
      { messageOrigin: "operator", inputSystemEntry: { type: "lock-granted" } },
    ]) {
      store.rows.set(WEBCHAT, { sessionId: "s-web", ownerAuthority: true, lastTurn: { sessionId: "s-web", turn } });
      unstampedTranscript("s-web");
      await expectRefused(WEBCHAT, EXEC_DONE);
    }
  });

  it("control: a row the build before wrote, whose last turn was a contact's, stays outside", async () => {
    store.rows.set(WEBCHAT, {
      sessionId: "s-web",
      ownerAuthority: true,
      lastTurn: { sessionId: "s-web", turn: { inputProvenance: { kind: "external_user", origin: "contact" } } },
    });
    unstampedTranscript("s-web");
    await expectRefused(WEBCHAT, EXEC_DONE);
  });

  it("control: never the row's last ended turn once a turn start is stamped in the transcript, which the row may not show", async () => {
    // A turn ran on this build (its message is stamped) whose start write failed: the row still holds only `lastTurn`.
    store.rows.set(WEBCHAT, {
      sessionId: "s-web",
      ownerAuthority: true,
      lastTurn: { sessionId: "s-web", turn: OPERATOR_TURN },
    });
    store.transcripts.set(
      "s-web",
      JSON.stringify({
        type: "message",
        id: "m-web",
        message: { role: "user", content: "outside words", playerOneTurnStart: "turn-unrecorded" },
      }),
    );
    await expectRefused(WEBCHAT, EXEC_DONE);
  });
});
