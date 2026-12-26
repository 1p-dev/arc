import { describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../../../config/sessions.js";
import type { RunEmbeddedPiAgentParams } from "./params.js";
import { pickStoredLastTurnFields, SESSION_PLACE_FIELDS } from "./session-last-turn-fields.js";
import {
  persistSessionAccountMove,
  persistSessionLastTurn,
  readStoredSessionLastTurn,
  toSessionLastRequest,
  toStoredSessionLastTurn,
} from "./session-last-turn-store.js";
import { toSessionLastTurn } from "./session-last-turn.js";

// A session's last measured turn on its stored row, so a run that only
// compacts after a restart repeats it (session-compaction-strategies, task 4.1).

const CONFIG_MARKER = "config-only-marker-7f3a";

function run(over: Partial<RunEmbeddedPiAgentParams> = {}): RunEmbeddedPiAgentParams {
  return {
    sessionId: "s-1",
    sessionKey: "agent:main:chat:one",
    sessionFile: "/state/agents/main/sessions/s-1.jsonl",
    workspaceDir: "/workspaces/main",
    prompt: "what is in the box",
    runId: "run-1",
    timeoutMs: 60_000,
    provider: "anthropic",
    model: "claude-x",
    authProfileId: "anthropic:work",
    extraSystemPrompt: "You are in the web chat.",
    // The configuration is read live and never stored, whatever it holds.
    config: { agents: { defaults: { workspace: CONFIG_MARKER } } },
    onBlockReply: vi.fn(),
    abortSignal: new AbortController().signal,
    ...over,
  };
}

const reply = {
  timestamp: 1_799_000_000_000,
  provider: "anthropic",
  model: "claude-x",
  api: "anthropic-messages",
  usage: { input: 1_000, cacheRead: 90_000, cacheWrite: 500, output: 200 },
};

function row(over: Partial<SessionEntry> = {}): SessionEntry {
  return { sessionId: "s-1", updatedAt: 1, ...over };
}

/** A mutate dep over one row, as the store's own lock would run it. */
function store(initial: SessionEntry | undefined) {
  let current = initial;
  const mutateSessionStoreEntry = vi.fn(
    async (params: { mutate: (existing: SessionEntry | undefined) => SessionEntry | undefined }) => {
      const next = params.mutate(current);
      if (next) {
        current = next;
      }
      return current ?? null;
    },
  );
  return { mutateSessionStoreEntry, row: () => current };
}

describe("the last request a reply measured", () => {
  it("is when it started, where it went and the provider's count of its prompt", () => {
    expect(toSessionLastRequest(reply, "anthropic:work")).toEqual({
      startedAt: 1_799_000_000_000,
      provider: "anthropic",
      model: "claude-x",
      api: "anthropic-messages",
      authProfileId: "anthropic:work",
      promptTokens: 91_500,
    });
  });

  it("is nothing without a provider count or a start", () => {
    expect(toSessionLastRequest({ ...reply, usage: undefined }, undefined)).toBeUndefined();
    expect(toSessionLastRequest({ ...reply, usage: { output: 5 } }, undefined)).toBeUndefined();
    expect(toSessionLastRequest({ ...reply, timestamp: undefined }, undefined)).toBeUndefined();
    expect(toSessionLastRequest(undefined, undefined)).toBeUndefined();
  });
});

describe("the stored record", () => {
  it("stores the in-memory record's plain data and nothing of the configuration or the delivery", async () => {
    const target = store(row());

    await persistSessionLastTurn({ run: run(), sessionIdUsed: "s-1", reply, authProfileId: "anthropic:work" }, target);

    const stored = target.row()?.lastTurn;
    expect(stored?.sessionId).toBe("s-1");
    expect(stored?.request).toMatchObject({ provider: "anthropic", promptTokens: 91_500 });
    const text = JSON.stringify(stored);
    expect(text).not.toContain(CONFIG_MARKER);
    expect(stored?.turn).not.toHaveProperty("config");
    expect(stored?.turn).not.toHaveProperty("prompt");
    expect(stored?.turn).not.toHaveProperty("onBlockReply");
    expect(stored?.turn).not.toHaveProperty("abortSignal");
    // What it reads back is the record this process keeps in memory, less its place.
    const read = readStoredSessionLastTurn(target.row());
    expect(read.ok && read.fields).toEqual(
      pickStoredLastTurnFields(JSON.parse(JSON.stringify(toSessionLastTurn(run()))) as Record<string, unknown>),
    );
    expect(read.ok && read.fields).toMatchObject({
      provider: "anthropic",
      extraSystemPrompt: "You are in the web chat.",
    });
  });

  it("keeps the accounts the turn could use together with the order to ask them in", async () => {
    const target = store(row());
    const accounts = { allowedProfileIds: ["anthropic:work", "anthropic:home"], allowedInOrder: true };

    await persistSessionLastTurn({ run: run(accounts), sessionIdUsed: "s-1", reply }, target);

    const read = readStoredSessionLastTurn(target.row());
    expect(read.ok && read.fields).toMatchObject(accounts);
  });

  it("stores no place: no session key, agent, transcript, workspace or agent directory", async () => {
    const target = store(row());

    await persistSessionLastTurn(
      { run: run({ agentId: "main", agentDir: "/state/agents/main/agent" }), sessionIdUsed: "s-1", reply },
      target,
    );

    const stored = target.row()?.lastTurn?.turn;
    for (const field of SESSION_PLACE_FIELDS) {
      expect(stored).not.toHaveProperty(field);
    }
  });

  it("reads back only the allow-listed fields of a record, whatever else it holds", () => {
    const request = toSessionLastRequest(reply, undefined)!;
    // A record that names its own place, as one written before the allow list, or by hand.
    const lastTurn = {
      sessionId: "s-1",
      turn: {
        sessionId: "s-1",
        sessionKey: "agent:main:chat:other",
        sessionFile: "/elsewhere/other.jsonl",
        workspaceDir: "/elsewhere",
        agentDir: "/elsewhere/agent",
        provider: "anthropic",
        senderIsOwner: true,
        notAField: "kept nowhere",
      },
      request,
    };

    const read = readStoredSessionLastTurn(row({ lastTurn }));

    expect(read).toEqual({ ok: true, fields: { provider: "anthropic", senderIsOwner: true }, request });
  });

  // An older build stored the single `scheduledJob`; it may have reached an instance, so a turn it
  // stored is read back as the one job it named (`sessions/turn-scheduled-jobs.ts`, `storedTurnScheduledJobs`).
  it("reads back a scheduled job an older build stored under its old name as the list", () => {
    const request = toSessionLastRequest(reply, undefined)!;
    const read = readStoredSessionLastTurn(
      row({ lastTurn: { sessionId: "s-1", turn: { provider: "anthropic", scheduledJob: "job-old" }, request } }),
    );
    expect(read).toEqual({ ok: true, fields: { provider: "anthropic", scheduledJobs: ["job-old"] }, request });
  });

  it("keeps where a scheduled job's answer went, one that can't be told included", async () => {
    for (const answerTarget of [{ channel: "telegram", to: "-1001" }, {}]) {
      const target = store(row());

      await persistSessionLastTurn(
        { run: run({ trigger: "cron", answerTarget }), sessionIdUsed: "s-1", reply },
        target,
      );

      const read = readStoredSessionLastTurn(target.row());
      expect(read.ok && read.fields.answerTarget).toEqual(answerTarget);
    }
  });

  it("does not store the skills snapshot twice when it is the row's own, and reads it back from the row", () => {
    const skillsSnapshot = { prompt: "skills: alpha", skills: [{ name: "alpha" }] };
    const turn = toSessionLastTurn(run({ skillsSnapshot }));
    const request = toSessionLastRequest(reply, undefined)!;

    const stored = toStoredSessionLastTurn({ turn, request, rowSkillsSnapshot: skillsSnapshot });
    expect(stored.turn).not.toHaveProperty("skillsSnapshot");
    expect(stored.skillsSnapshotFromRow).toBe(true);
    const read = readStoredSessionLastTurn(row({ lastTurn: stored, skillsSnapshot }));
    expect(read.ok && read.fields.skillsSnapshot).toEqual(skillsSnapshot);

    const other = toStoredSessionLastTurn({ turn, request, rowSkillsSnapshot: { prompt: "other", skills: [] } });
    expect(other.turn.skillsSnapshot).toEqual(skillsSnapshot);
    expect(other).not.toHaveProperty("skillsSnapshotFromRow");
  });

  it("is refused for a row now on another transcript", () => {
    const stored = toStoredSessionLastTurn({
      turn: toSessionLastTurn(run()),
      request: toSessionLastRequest(reply, undefined)!,
      rowSkillsSnapshot: undefined,
    });

    expect(readStoredSessionLastTurn(row({ sessionId: "s-2", lastTurn: stored }))).toEqual({
      ok: false,
      reason: "other_transcript",
    });
    expect(readStoredSessionLastTurn(row())).toEqual({ ok: false, reason: "none" });
    expect(
      readStoredSessionLastTurn(
        row({ lastTurn: { ...stored, turn: ["not", "a", "turn"] as unknown as Record<string, unknown> } }),
      ),
    ).toEqual({ ok: false, reason: "malformed" });
    expect(
      readStoredSessionLastTurn(
        row({ lastTurn: { ...stored, request: undefined as unknown as typeof stored.request } }),
      ),
    ).toEqual({ ok: false, reason: "malformed" });
  });

  it("is not written onto a row reset while the run drained, nor for a run on another transcript", async () => {
    const reset = store(row({ sessionId: "s-2" }));
    await persistSessionLastTurn({ run: run(), sessionIdUsed: "s-1", reply }, reset);
    expect(reset.row()).not.toHaveProperty("lastTurn");

    const moved = store(row());
    await persistSessionLastTurn({ run: run(), sessionIdUsed: "s-9", reply }, moved);
    expect(moved.mutateSessionStoreEntry).not.toHaveBeenCalled();
  });

  it("is written only for a turn of the session with a measured reply, and never a heartbeat's", async () => {
    for (const over of [
      { compactOnly: { operationId: "e", requestSource: "user" as const } },
      { promptDryRun: true },
      // A heartbeat runs in the main session; its request is not the one idle times or repeats.
      { trigger: "heartbeat" },
    ]) {
      const target = store(row());
      await persistSessionLastTurn({ run: run(over), sessionIdUsed: "s-1", reply }, target);
      expect(target.mutateSessionStoreEntry).not.toHaveBeenCalled();
    }
    const unmeasured = store(row());
    await persistSessionLastTurn(
      { run: run(), sessionIdUsed: "s-1", reply: { ...reply, usage: undefined } },
      unmeasured,
    );
    expect(unmeasured.mutateSessionStoreEntry).not.toHaveBeenCalled();
  });

  // A-1127-03: the operator's own turn marks the chat as theirs, so idle's default stays on when an agent's message or
  // a scheduled run is the last turn (compaction-settings.ts).
  it("marks the chat with the operator's own turn, and keeps the mark through an agent's turn", async () => {
    const operator = {
      trigger: "user" as const,
      senderIsOwner: true,
      messageChannel: "webchat",
      inputProvenance: { kind: "external_user" as const, sourceChannel: "webchat" },
    };
    const target = store(row());
    const before = Date.now();
    await persistSessionLastTurn({ run: run(operator), sessionIdUsed: "s-1", reply }, target);
    const markedAt = target.row()?.operatorTurnAt;
    expect(markedAt).toBeGreaterThanOrEqual(before);

    const agent = { ...operator, senderIsOwner: false, inputProvenance: { kind: "inter_session" as const } };
    await persistSessionLastTurn({ run: run(agent), sessionIdUsed: "s-1", reply }, target);
    expect(target.row()?.operatorTurnAt).toBe(markedAt);
    expect(target.row()?.lastTurn?.turn).toMatchObject({ inputProvenance: { kind: "inter_session" } });

    const untouched = store(row());
    await persistSessionLastTurn({ run: run(agent), sessionIdUsed: "s-1", reply }, untouched);
    expect(untouched.row()).not.toHaveProperty("operatorTurnAt");
  });

  it("never throws: a store that fails leaves the turn done", async () => {
    const failing = { mutateSessionStoreEntry: vi.fn(async () => Promise.reject(new Error("locked"))) };
    await expect(persistSessionLastTurn({ run: run(), sessionIdUsed: "s-1", reply }, failing)).resolves.toBeUndefined();
  });
});

describe("the account a session moved to", () => {
  const moved = { ...reply };

  it("becomes the session's account when a turn moved off its placed account at a limit", async () => {
    const target = store(row({ authProfileOverride: "anthropic:d2", authProfileOverrideSource: "auto" }));

    await persistSessionLastTurn(
      {
        run: run(),
        sessionIdUsed: "s-1",
        reply: moved,
        authProfileId: "anthropic:d4",
        accountMovedFrom: "anthropic:d2",
      },
      target,
    );

    // So the next turn starts on d4, and does not go back to d2 when d2 clears.
    expect(target.row()).toMatchObject({ authProfileOverride: "anthropic:d4", authProfileOverrideSource: "auto" });
    // And the row says why, and from where.
    expect(target.row()?.authProfileMove).toMatchObject({ from: "anthropic:d2", to: "anthropic:d4", cause: "limit" });
  });

  it("writes an overflow compaction's move as the session's, off its placed account only", async () => {
    const placed = store(row({ authProfileOverride: "anthropic:d2", authProfileOverrideSource: "auto" }));
    await persistSessionAccountMove(
      {
        config: undefined,
        sessionKey: "agent:main:chat:one",
        from: "anthropic:d2",
        to: "anthropic:d1",
        cause: "compaction",
        now: 42,
      },
      placed,
    );
    expect(placed.row()).toMatchObject({
      authProfileOverride: "anthropic:d1",
      authProfileOverrideSource: "auto",
      authProfileMove: { from: "anthropic:d2", to: "anthropic:d1", at: 42, cause: "compaction" },
    });

    const named = store(row({ authProfileOverride: "anthropic:d2", authProfileOverrideSource: "user" }));
    await persistSessionAccountMove(
      {
        config: undefined,
        sessionKey: "agent:main:chat:one",
        from: "anthropic:d2",
        to: "anthropic:d1",
        cause: "compaction",
      },
      named,
    );
    expect(named.row()?.authProfileOverride).toBe("anthropic:d2");
    expect(named.row()?.authProfileMove).toBeUndefined();
  });

  it("keeps the chat's fast mode for the account it left", async () => {
    const placed = { authProfileOverride: "anthropic:d2", authProfileOverrideSource: "auto" as const };
    const move = {
      config: undefined,
      sessionKey: "agent:main:chat:one",
      from: "anthropic:d2",
      to: "anthropic:d1",
      cause: "limit" as const,
      now: 42,
    };
    const on = store(row({ ...placed, fastMode: true, fastModeCostShown: true }));
    await persistSessionAccountMove(move, on);
    expect(on.row()?.fastModeFor).toEqual({ accounts: ["anthropic:d2"], at: 42 });

    const off = store(row(placed));
    await persistSessionAccountMove(move, off);
    expect(off.row()).not.toHaveProperty("fastModeFor");
  });

  it("goes on the row of a chat that moved from the account its default names, and on no other empty row", async () => {
    const move = {
      config: undefined,
      sessionKey: "agent:main:chat:one",
      from: "anthropic:d2",
      to: "anthropic:d1",
      cause: "unavailable" as const,
    };
    const fromRoute = store(row());
    await persistSessionAccountMove({ ...move, fromRoute: true }, fromRoute);
    expect(fromRoute.row()).toMatchObject({
      authProfileOverride: "anthropic:d1",
      authProfileOverrideSource: "auto",
      authProfileMove: { from: "anthropic:d2", to: "anthropic:d1", cause: "unavailable" },
    });

    const unnamed = store(row());
    await persistSessionAccountMove(move, unnamed);
    expect(unnamed.row()?.authProfileOverride).toBeUndefined();

    const pickedMeanwhile = store(row({ modelOverride: "claude-opus-5-5" }));
    await persistSessionAccountMove({ ...move, fromRoute: true }, pickedMeanwhile);
    expect(pickedMeanwhile.row()?.authProfileOverride).toBeUndefined();
  });

  it("goes on the row of a chat that moved from the account in its model, while that is still the one there", async () => {
    const move = {
      config: undefined,
      sessionKey: "agent:main:chat:one",
      from: "anthropic:d2",
      to: "anthropic:d1",
      cause: "limit" as const,
    };
    const inModel = store(row({ modelOverride: "claude-opus-5-5@anthropic:d2" }));
    await persistSessionAccountMove(move, inModel);
    expect(inModel.row()).toMatchObject({
      modelOverride: "claude-opus-5-5@anthropic:d2",
      authProfileOverride: "anthropic:d1",
      authProfileOverrideSource: "auto",
      authProfileMove: { from: "anthropic:d2", to: "anthropic:d1", cause: "limit" },
    });

    const fast = { fastMode: true, fastModeCostShown: true as const };
    const withFast = store(row({ modelOverride: "claude-opus-5-5@anthropic:d2", ...fast }));
    await persistSessionAccountMove(move, withFast);
    expect(withFast.row()?.fastModeFor?.accounts).toEqual(["anthropic:d2"]);

    const another = store(row({ modelOverride: "claude-opus-5-5@anthropic:d3" }));
    await persistSessionAccountMove(move, another);
    expect(another.row()?.authProfileOverride).toBeUndefined();
  });

  it("never replaces an account the user named, which recovers when its limit clears", async () => {
    const target = store(row({ authProfileOverride: "anthropic:d2", authProfileOverrideSource: "user" }));

    await persistSessionLastTurn(
      {
        run: run(),
        sessionIdUsed: "s-1",
        reply: moved,
        authProfileId: "anthropic:d4",
        accountMovedFrom: "anthropic:d2",
      },
      target,
    );

    expect(target.row()).toMatchObject({ authProfileOverride: "anthropic:d2", authProfileOverrideSource: "user" });
  });

  it("leaves a row whose account changed during the turn", async () => {
    const target = store(row({ authProfileOverride: "anthropic:d1", authProfileOverrideSource: "auto" }));

    await persistSessionLastTurn(
      {
        run: run(),
        sessionIdUsed: "s-1",
        reply: moved,
        authProfileId: "anthropic:d4",
        accountMovedFrom: "anthropic:d2",
      },
      target,
    );

    expect(target.row()?.authProfileOverride).toBe("anthropic:d1");
  });
});
