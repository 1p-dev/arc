import { describe, expect, it, vi } from "vitest";
import { ARC, arcServiceDeps, memoryJournal } from "./journal.test-helpers.js";
import { JOURNAL_RPC_METHODS as M, createJournalHandlers } from "./rpc.js";

/**
 * `journal.append` takes a headline and a waiting entry's answer choices as
 * the `journal` tool does: one validator (`fields.ts`), so no door is left
 * with other rules.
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
      client: { connect: { role: "operator", scopes: ["operator.write"] } },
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

describe("journal.append's headline and choices", () => {
  it("writes them, says when the headline was cut, and journal.query reads them back", async () => {
    const call = harness();
    const written = await call(M.append, {
      ...WAITING,
      headline: `Waits on the operator: ${"merge ".repeat(12)}`,
      options: ["Merge", "Hold"],
      recommendation: "Merge",
      default: "Hold",
      defaultBy: "2026-11-23T23:30:00+01:00",
    });
    expect(written.result).toMatchObject({ ok: true, warning: expect.stringMatching(/headline/) });
    const read = await call(M.query, { taskId: "t-9" });
    const [entry] = (read.result?.entries ?? []) as Array<Record<string, unknown>>;
    expect(entry).toMatchObject({
      options: ["Merge", "Hold"],
      recommendation: "Merge",
      default: "Hold",
      defaultBy: "2026-11-23T23:30:00+01:00",
    });
    expect(String(entry.headline)).toHaveLength(60);
  });

  it.each<[string, Record<string, unknown>]>([
    ["headline", { headline: "a\u0007b" }],
    ["options", { options: ["a", "b", "c", "d", "e", "f"] }],
    ["recommendation", { options: ["a"], recommendation: "z" }],
    ["options", { status: "active", options: ["a"] }],
  ])("refuses a bad %s by name, as the tool does", async (field, extra) => {
    const call = harness();
    const refused = await call(M.append, { ...WAITING, ...extra });
    expect(refused.ok).toBe(false);
    expect(refused.error?.message).toMatch(new RegExp(`^${field}`));
  });
});
