import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExecApprovalManager } from "../../../gateway/exec-approval-manager.js";
import { createExecApprovalHandlers } from "../../../gateway/server-methods/exec-approval.js";
import { systemInputProvenance } from "../../session-input/system-input-provenance.js";
import {
  forgetWaitingTakeOnCard,
  keepWaitingTakeOnCard,
  markTakeOnCardAnswered,
  readWaitingTakeOnCards,
  seedTakeOnCardsDroppedOnRestart,
  TAKE_ON_CARDS_FILENAME,
  tellTakeOnCardsDroppedOnRestart,
  type TellDroppedDeps,
  type WaitingTakeOnCard,
} from "./take-on-card-restart.js";
import {
  clearTakeOnCardsForTest,
  raiseTakeOnCardPending,
  takeOnCardWaiting,
  type TakeOnCardPendingDeps,
} from "./take-on-card.js";

let tempDir = "";
let storeFile = "";

beforeEach(async () => {
  clearTakeOnCardsForTest();
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "take-on-card-restart-"));
  storeFile = path.join(tempDir, TAKE_ON_CARDS_FILENAME);
});

afterEach(async () => {
  clearTakeOnCardsForTest();
  if (tempDir) {
    await fs.rm(tempDir, { recursive: true, force: true });
    tempDir = "";
  }
});

function fileStore(file: string): NonNullable<TakeOnCardPendingDeps["waiting"]> {
  return {
    keep: (card) => keepWaitingTakeOnCard(card, { file }),
    markAnswered: (id) => markTakeOnCardAnswered(id, { file }),
    forget: (id) => forgetWaitingTakeOnCard(id, { file }),
  };
}

function resolveHarness(manager: ExecApprovalManager) {
  const handlers = createExecApprovalHandlers(manager, {
    appendSystemEntry: (async () => ({ ok: true })) as never,
  });
  const context = {
    broadcast: () => {},
    hasExecApprovalClients: () => true,
    logGateway: { warn: () => {}, error: () => {} },
  };
  const client = { connId: "c1", connect: { client: { id: "test-client" } } };
  return async (id: string) => {
    let answer: {
      ok: boolean;
      payload?: { error?: string; message?: string; expiredAtMs?: number };
      error?: { code?: string; message?: string };
    } = { ok: true };
    await (handlers["exec.approval.resolve"]({
      params: { id, decision: "allow-once" },
      respond: (ok: boolean, payload?: unknown, error?: unknown) => {
        answer = {
          ok,
          payload: payload as typeof answer.payload,
          error: error as typeof answer.error,
        };
      },
      context,
      client,
    } as never) as Promise<void>);
    return answer;
  };
}

describe("turn-on card restart sweep", () => {
  it("persists a pending card with 0600 mode, and after a simulated restart expires it and tells the waiting chat", async () => {
    const waiting = fileStore(storeFile);
    const fixedAskTime = Date.parse("2026-12-21T08:00:00.000Z");
    const fixedBootTime = fixedAskTime + 60_000;
    vi.useFakeTimers();
    try {
      vi.setSystemTime(fixedAskTime);

      // 1. Raise a pending turn-on card that stays unanswered before restart.
      const raised = await raiseTakeOnCardPending(
        {
          line: 'Turn on "Use in Arc" for vendor-off (sign-in)?',
          turn: {
            sessionKey: "agent:arc-manager:subagent:a2a-lead",
            agentId: "arc-manager",
            origin: {
              origin: "direct",
              passedOn: true,
              scheduledJobs: ["job-1"],
              scheduledJobMakers: { "job-1": { writtenBy: "operator", timer: true } },
            },
          },
          agentId: "arc-manager",
        },
        async () => ({ event: "completed", text: "should not run after restart" }),
        {
          askOperator: () => new Promise<boolean | null>(() => undefined),
          deliverNote: async () => undefined,
          recordNote: async () => undefined,
          waiting,
          now: () => fixedAskTime,
        },
      );
      expect(raised).toEqual({ ok: true, approvalId: expect.any(String) });
      if (!raised.ok) {
        return;
      }

      const stat = await fs.stat(storeFile);
      expect(stat.mode & 0o777).toBe(0o600);
      const saved = await readWaitingTakeOnCards({ file: storeFile });
      expect(saved).toHaveLength(1);
      expect(saved[0]).toMatchObject({
        id: raised.approvalId,
        sessionKey: "agent:arc-manager:subagent:a2a-lead",
        origin: "direct",
        scheduledJobs: ["job-1"],
        scheduledJobMakers: { "job-1": { writtenBy: "operator", timer: true } },
      });

      // 2. Simulate gateway restart: in-memory state is wiped, new ExecApprovalManager boots.
      vi.setSystemTime(fixedBootTime);
      clearTakeOnCardsForTest();
      const restartedManager = new ExecApprovalManager();
      const dropped = await seedTakeOnCardsDroppedOnRestart({
        file: storeFile,
        now: () => fixedBootTime,
        markExpired: (id, atMs) => restartedManager.rememberDroppedOnRestart(id, atMs),
      });

      expect(dropped).toHaveLength(1);
      expect(dropped[0]?.id).toBe(raised.approvalId);
      // File is cleared once seeded.
      expect(await readWaitingTakeOnCards({ file: storeFile })).toEqual([]);

      // 3. A late Yes on the dropped card (full id or 8-char prefix) is refused with restart wording.
      const resolve = resolveHarness(restartedManager);
      for (const lookupId of [raised.approvalId, raised.approvalId.slice(0, 8)]) {
        const late = await resolve(lookupId);
        expect(late.ok).toBe(false);
        expect(late.payload?.error).toBe("approval_expired");
        expect(late.payload?.message).toMatch(/Arc restarted/i);
        expect(late.payload?.message).toMatch(/Nothing was changed/i);
        expect(late.payload?.expiredAtMs).toBe(fixedBootTime);
      }

      // 4. Boot sweep closes the card entry and tells the waiting chat with frozen provenance.
      const entries: Array<Parameters<TellDroppedDeps["recordEntry"]>[0]> = [];
      const delivered: Array<Parameters<TellDroppedDeps["deliverNote"]>[0]> = [];
      const recorded: Array<Parameters<TellDroppedDeps["recordNote"]>[0]> = [];
      await tellTakeOnCardsDroppedOnRestart(dropped, {
        recordEntry: async (entry) => {
          entries.push(entry);
        },
        deliverNote: async (note) => {
          delivered.push(note);
        },
        recordNote: async (note) => {
          recorded.push(note);
        },
        expiredAtMs: fixedBootTime,
      });

      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        sessionKey: saved[0].cardSessionKey,
        type: "exec-approval",
        rollupKey: `exec-approval:${raised.approvalId}`,
        idempotencyKey: `exec-approval:${raised.approvalId}:restarted`,
        data: expect.objectContaining({
          source: "take-on",
          event: "expired",
          approvalId: raised.approvalId,
          reason: "restarted",
          expiredAtMs: fixedBootTime,
          openCommand: true,
        }),
      });

      expect(recorded).toEqual([]);
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toMatchObject({
        sessionKey: "agent:arc-manager:subagent:a2a-lead",
        idempotencyKey: `take-on-card:${raised.approvalId}`,
        steerMode: "defer",
        delivery: { deliver: false },
        input: {
          kind: "system",
          type: "exec-approval",
          rollupKey: `exec-approval:${raised.approvalId}`,
          origin: "direct",
          scheduledJobs: ["job-1"],
          scheduledJobMakers: { "job-1": { writtenBy: "operator", timer: true } },
          data: expect.objectContaining({
            source: "take-on",
            event: "expired",
            reason: "restarted",
            expiredAtMs: fixedBootTime,
          }),
        },
      });
      expect(delivered[0]?.input.text).toMatch(/expired during the restart/i);
      expect(delivered[0]?.input.text).toMatch(/ask again/i);
      expect(delivered[0]?.input.text).toMatch(/nothing was changed/i);
      // Provenance carried into systemInputProvenance stays outside ("direct"), never elevated to operator.
      expect(systemInputProvenance(delivered[0].input).inputProvenance).toMatchObject({
        kind: "internal_system",
        origin: "direct",
        scheduledJobs: ["job-1"],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes a helper's card in cardSessionKey with cardOnly while telling the asking sessionKey", async () => {
    const card: WaitingTakeOnCard = {
      id: "helper-card-1234",
      sessionKey: "agent:helper:subagent:child-1",
      cardSessionKey: "agent:main:main",
      line: 'Turn on "Use in Arc" for vendor-off?',
      expiresAtMs: 1_760_000_300_000,
      origin: "operator",
    };
    const entries: Array<Parameters<TellDroppedDeps["recordEntry"]>[0]> = [];
    const delivered: Array<Parameters<TellDroppedDeps["deliverNote"]>[0]> = [];

    await tellTakeOnCardsDroppedOnRestart([card], {
      recordEntry: async (entry) => {
        entries.push(entry);
      },
      deliverNote: async (note) => {
        delivered.push(note);
      },
      recordNote: async () => undefined,
      expiredAtMs: 1_760_000_050_000,
    });

    expect(entries).toHaveLength(1);
    expect(entries[0]?.sessionKey).toBe("agent:main:main");
    expect(entries[0]?.data.cardOnly).toBe(true);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.sessionKey).toBe("agent:helper:subagent:child-1");
  });

  it("quotes the agent's own line of the card in the restart note, and keeps the real line for the operator", async () => {
    await keepWaitingTakeOnCard(
      {
        id: "sandboxed-card-1",
        sessionKey: "agent:main:main",
        cardSessionKey: "agent:main:main",
        line: 'Turn on "Use in Arc" for jane.doe@example.com?',
        agentLine: 'Turn on "Use in Arc" for vendor-off:acct-1a2b3c?',
        expiresAtMs: 1_760_000_300_000,
        origin: "operator",
      },
      { file: storeFile },
    );
    const [card] = await readWaitingTakeOnCards({ file: storeFile });
    expect(card?.agentLine).toBe('Turn on "Use in Arc" for vendor-off:acct-1a2b3c?');
    const entries: Array<Parameters<TellDroppedDeps["recordEntry"]>[0]> = [];
    const delivered: Array<Parameters<TellDroppedDeps["deliverNote"]>[0]> = [];
    await tellTakeOnCardsDroppedOnRestart([card], {
      recordEntry: async (entry) => void entries.push(entry),
      deliverNote: async (note) => void delivered.push(note),
      recordNote: async () => undefined,
      expiredAtMs: 1_760_000_050_000,
    });
    expect(delivered[0]?.input.text).toContain("vendor-off:acct-1a2b3c");
    expect(delivered[0]?.input.text).not.toContain("jane");
    // The card's own entry keeps the line the operator was shown.
    expect(entries[0]?.data.command).toBe('Turn on "Use in Arc" for jane.doe@example.com?');
  });

  it("records without waking a turn when the asking turn had no trusted provenance stamp", async () => {
    const waiting = fileStore(storeFile);
    const raised = await raiseTakeOnCardPending(
      {
        line: 'Turn on "Use in Arc" for vendor-off?',
        turn: {
          sessionKey: "agent:main:main",
          agentId: "main",
          origin: { origin: "operator", passedOn: false, doorDefault: true },
        },
      },
      async () => ({ event: "completed", text: "" }),
      {
        askOperator: () => new Promise<boolean | null>(() => undefined),
        deliverNote: async () => undefined,
        recordNote: async () => undefined,
        waiting,
      },
    );
    expect(raised.ok).toBe(true);
    if (!raised.ok) {
      return;
    }

    const dropped = await seedTakeOnCardsDroppedOnRestart({
      file: storeFile,
      markExpired: () => undefined,
    });
    expect(dropped).toHaveLength(1);
    expect(dropped[0]?.origin).toBeUndefined();

    const delivered: unknown[] = [];
    const recorded: Array<Parameters<TellDroppedDeps["recordNote"]>[0]> = [];
    await tellTakeOnCardsDroppedOnRestart(dropped, {
      recordEntry: async () => undefined,
      deliverNote: async (note) => {
        delivered.push(note);
      },
      recordNote: async (note) => {
        recorded.push(note);
      },
    });

    expect(delivered).toEqual([]);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.sessionKey).toBe("agent:main:main");
    expect(recorded[0]?.text).toMatch(/expired during the restart/i);
  });

  it("marks a card answered before onAnswer('yes') runs so a crash mid-apply never claims nothing changed", async () => {
    const waiting = fileStore(storeFile);
    let resolveCard: ((yes: boolean | null) => void) | undefined;
    let onAnswerStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      onAnswerStarted = resolve;
    });

    const raised = await raiseTakeOnCardPending(
      {
        line: 'Turn on "Use in Arc" for vendor-off?',
        turn: {
          sessionKey: "agent:main:main",
          agentId: "main",
          origin: { origin: "operator", passedOn: false },
        },
      },
      async () => {
        onAnswerStarted();
        // Simulate crash mid-apply: promise never resolves.
        return await new Promise(() => undefined);
      },
      {
        askOperator: () => new Promise<boolean | null>((resolve) => (resolveCard = resolve)),
        deliverNote: async () => undefined,
        recordNote: async () => undefined,
        waiting,
      },
    );
    expect(raised.ok).toBe(true);
    if (!raised.ok) {
      return;
    }

    resolveCard?.(true);
    await started;

    // On disk the card is marked answered before onAnswer finished.
    const saved = await readWaitingTakeOnCards({ file: storeFile });
    expect(saved).toEqual([expect.objectContaining({ id: raised.approvalId, answered: true })]);

    // Simulated restart: answered card is NOT added to droppedOnRestart and NOT closed as "nothing changed".
    const markedExpired: string[] = [];
    const dropped = await seedTakeOnCardsDroppedOnRestart({
      file: storeFile,
      markExpired: (id) => markedExpired.push(id),
    });
    expect(markedExpired).toEqual([]);
    expect(dropped).toHaveLength(1);

    const entries: unknown[] = [];
    const delivered: Array<Parameters<TellDroppedDeps["deliverNote"]>[0]> = [];
    await tellTakeOnCardsDroppedOnRestart(dropped, {
      recordEntry: async (entry) => {
        entries.push(entry);
      },
      deliverNote: async (note) => {
        delivered.push(note);
      },
      recordNote: async () => undefined,
    });

    expect(entries).toEqual([]);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.input.text).toMatch(/may have been applied, or not/i);
    expect(delivered[0]?.input.text).not.toMatch(/nothing was changed/i);
  });

  it("forgets a card once answered normally so a later restart sends no duplicate note", async () => {
    const waiting = fileStore(storeFile);
    let resolveCard: ((yes: boolean | null) => void) | undefined;
    const delivered: unknown[] = [];
    const order: string[] = [];

    const raised = await raiseTakeOnCardPending(
      {
        line: 'Turn on "Use in Arc" for vendor-off?',
        turn: {
          sessionKey: "agent:main:main",
          agentId: "main",
          origin: { origin: "operator", passedOn: false },
        },
      },
      async () => {
        order.push("onAnswer");
        return { event: "completed", text: "Turned on." };
      },
      {
        askOperator: () => {
          order.push("askOperator");
          return new Promise<boolean | null>((resolve) => (resolveCard = resolve));
        },
        deliverNote: async (note) => {
          order.push("deliverNote");
          delivered.push(note);
        },
        recordNote: async () => undefined,
        waiting: {
          keep: async (card) => {
            order.push("keep");
            await waiting.keep(card);
          },
          markAnswered: async (id) => {
            order.push("markAnswered");
            await waiting.markAnswered(id);
          },
          forget: async (id) => {
            order.push("forget");
            await waiting.forget(id);
          },
        },
      },
    );
    expect(raised.ok).toBe(true);
    resolveCard?.(true);
    await vi.waitFor(() =>
      expect(order).toEqual(["keep", "askOperator", "markAnswered", "onAnswer", "deliverNote", "forget"]),
    );
    expect(delivered).toHaveLength(1);

    const dropped = await seedTakeOnCardsDroppedOnRestart({
      file: storeFile,
      markExpired: () => undefined,
    });
    expect(dropped).toEqual([]);
  });

  it("fails closed if the waiting card cannot be saved: raises nothing and releases the session slot", async () => {
    const askOperator = vi.fn(async () => true);
    const raised = await raiseTakeOnCardPending(
      {
        line: 'Turn on "Use in Arc" for vendor-off?',
        turn: {
          sessionKey: "agent:main:main",
          agentId: "main",
          origin: { origin: "operator", passedOn: false },
        },
      },
      async () => ({ event: "completed", text: "" }),
      {
        askOperator,
        waiting: {
          keep: async () => {
            throw new Error("ENOSPC");
          },
          markAnswered: async () => undefined,
          forget: async () => undefined,
        },
      },
    );

    expect(raised).toMatchObject({ ok: false, error: "not_kept" });
    expect(askOperator).not.toHaveBeenCalled();
    expect(takeOnCardWaiting("agent:main:main")).toBe(false);
  });

  it("fails closed if markAnswered throws on Yes: does not run onAnswer and tells the chat nothing changed", async () => {
    const onAnswer = vi.fn(async () => ({ event: "completed" as const, text: "Turned on." }));
    const delivered: Array<{ text: string; event: unknown }> = [];
    const raised = await raiseTakeOnCardPending(
      {
        line: 'Turn on "Use in Arc" for vendor-off?',
        turn: {
          sessionKey: "agent:main:main",
          agentId: "main",
          origin: { origin: "operator", passedOn: false },
        },
      },
      onAnswer,
      {
        askOperator: async () => true,
        deliverNote: async (params) => {
          if (params.input.kind !== "system") {
            throw new Error(`expected a system input, got ${params.input.kind}`);
          }
          delivered.push({ text: params.input.text, event: params.input.data?.event });
        },
        recordNote: async () => undefined,
        waiting: {
          keep: async () => undefined,
          markAnswered: async () => {
            throw new Error("EACCES");
          },
          forget: async () => undefined,
        },
      },
    );
    expect(raised.ok).toBe(true);
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    expect(onAnswer).not.toHaveBeenCalled();
    expect(delivered[0]).toEqual({
      text: expect.stringMatching(/nothing was changed/i),
      event: "failed",
    });
  });

  it("fails closed on missing, corrupt, wrong-version, or malformed store files without throwing into boot", async () => {
    // Missing file
    expect(await seedTakeOnCardsDroppedOnRestart({ file: storeFile, markExpired: () => undefined })).toEqual([]);

    // Corrupt JSON
    await fs.writeFile(storeFile, "{not json", "utf8");
    expect(await seedTakeOnCardsDroppedOnRestart({ file: storeFile, markExpired: () => undefined })).toEqual([]);

    // Wrong version
    await fs.writeFile(
      storeFile,
      JSON.stringify({
        version: 99,
        cards: [{ id: "a", sessionKey: "s", cardSessionKey: "s", line: "x", expiresAtMs: 1 }],
      }),
      "utf8",
    );
    expect(await seedTakeOnCardsDroppedOnRestart({ file: storeFile, markExpired: () => undefined })).toEqual([]);

    // Mixed valid and invalid entries + invalid origin stripped
    await fs.writeFile(
      storeFile,
      JSON.stringify({
        version: 1,
        cards: [
          { id: "", sessionKey: "s", cardSessionKey: "s", line: "bad", expiresAtMs: 1 },
          { id: "bad-exp", sessionKey: "s", cardSessionKey: "s", line: "bad", expiresAtMs: "nan" },
          {
            id: "good-card-1234",
            sessionKey: "agent:main:main",
            cardSessionKey: "agent:main:main",
            line: "Turn on X?",
            expiresAtMs: 1234,
            origin: "bogus-origin",
          },
        ],
      }),
      "utf8",
    );
    const marked: string[] = [];
    const dropped = await seedTakeOnCardsDroppedOnRestart({
      file: storeFile,
      markExpired: (id) => marked.push(id),
    });
    expect(marked).toEqual(["good-card-1234"]);
    expect(dropped).toEqual([
      {
        id: "good-card-1234",
        sessionKey: "agent:main:main",
        cardSessionKey: "agent:main:main",
        line: "Turn on X?",
        expiresAtMs: 1234,
      },
    ]);
  });

  it("honors AbortSignal between cards and bounds hanging delivery steps without rejecting", async () => {
    const controller = new AbortController();
    const told: string[] = [];
    const cards: WaitingTakeOnCard[] = [
      {
        id: "card-1",
        sessionKey: "agent:main:one",
        cardSessionKey: "agent:main:one",
        line: "One?",
        expiresAtMs: 1_760_000_300_000,
        origin: "operator",
      },
      {
        id: "card-2",
        sessionKey: "agent:main:two",
        cardSessionKey: "agent:main:two",
        line: "Two?",
        expiresAtMs: 1_760_000_300_000,
        origin: "operator",
      },
    ];

    await tellTakeOnCardsDroppedOnRestart(cards, {
      recordEntry: async () => undefined,
      deliverNote: async (note) => {
        told.push(note.sessionKey);
        controller.abort();
      },
      recordNote: async () => undefined,
      signal: controller.signal,
    });
    expect(told).toEqual(["agent:main:one"]);

    // A hanging deliverNote resolves once timeoutMs elapses and never rejects.
    await expect(
      tellTakeOnCardsDroppedOnRestart([cards[0]], {
        recordEntry: () => {
          throw new Error("sync failure");
        },
        deliverNote: () => new Promise(() => undefined),
        recordNote: async () => undefined,
        timeoutMs: 25,
      }),
    ).resolves.toBeUndefined();
  });
});
