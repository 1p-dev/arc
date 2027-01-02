import { describe, expect, it, vi } from "vitest";
import { ARC, arcServiceDeps, memoryJournal } from "./journal.test-helpers.js";
import { JOURNAL_RPC_METHODS as M, createJournalHandlers } from "./rpc.js";

/**
 * `journal.append` takes a headline as the `journal` tool does: one
 * validator (`fields.ts`), so no door is left with other rules.
 */

type Call = { ok: boolean; result?: Record<string, unknown>; error?: { code?: string; message?: string } };

function harness() {
  const { store } = memoryJournal();
  let clock = 1_000;
  const handlers = createJournalHandlers(() => arcServiceDeps(store, () => clock++));
  return async (method: string, params: unknown): Promise<Call> => {
    const respond = vi.fn();
    await handlers[method]?.({
      params,
      respond,
      client: {
        connect: {
          role: "operator",
          scopes: ["operator.admin", "operator.write"],
          client: { id: "player-one-control-ui", mode: "ui" },
        },
      },
    } as never);
    const [ok, result, error] = respond.mock.calls[0] ?? [];
    return { ok: ok === true, result, error };
  };
}

const WAITING = {
  sessionKey: ARC.worker2.sessionKey,
  kind: "status",
  scale: "task",
  urgency: "major",
  status: "waiting",
  note: "Ready to merge",
  taskId: "t-9",
};

describe("journal.append's headline", () => {
  it("writes it, says when it was cut, and journal.query reads it back", async () => {
    const call = harness();
    const written = await call(M.append, { ...WAITING, headline: `Waits on the operator: ${"merge ".repeat(12)}` });
    expect(written.result).toMatchObject({ ok: true, warning: expect.stringMatching(/headline/) });
    const read = await call(M.query, { taskId: "t-9" });
    const [entry] = (read.result?.entries ?? []) as Array<Record<string, unknown>>;
    expect(String(entry.headline)).toHaveLength(60);
  });

  it("refuses a bad headline by name, as the tool does", async () => {
    const call = harness();
    const refused = await call(M.append, { ...WAITING, headline: "a\u0007b" });
    expect(refused.ok).toBe(false);
    expect(refused.error?.message).toMatch(/^headline/);
  });
});
