import { describe, expect, it, vi } from "vitest";
import { ARC, arcServiceDeps, memoryJournal } from "./journal.test-helpers.js";
import { JOURNAL_RPC_METHODS as M, createJournalHandlers } from "./rpc.js";

/**
 * A parameter name a caller made up is the caller's text, and the gateway logs
 * an error frame's message when verbose (`logWs`). So the journal methods
 * refuse an unknown parameter by count and by what they do take, never by
 * repeating the name (review of lane C, finding 12).
 */

const MARKER = "zq-unknown-param-name-marker";

async function errorMessage(method: string, params: Record<string, unknown>): Promise<string> {
  const handlers = createJournalHandlers(() => arcServiceDeps(memoryJournal().store));
  const respond = vi.fn();
  await handlers[method]?.({ params, respond } as never);
  const [ok, , error] = respond.mock.calls[0] ?? [];
  expect(ok).toBe(false);
  return String((error as { message?: string } | undefined)?.message);
}

describe("a journal method sent a parameter it does not take", () => {
  it.each([
    [M.append, { sessionKey: ARC.worker1.sessionKey, status: "active", note: "x", [MARKER]: 1 }],
    [M.query, { [MARKER]: "x", [`${MARKER}-2`]: "y" }],
  ])("%s refuses it without repeating the name", async (method, params) => {
    const message = await errorMessage(method, params);
    expect(message).not.toContain(MARKER);
    expect(message).toMatch(/does not take/);
  });
});
