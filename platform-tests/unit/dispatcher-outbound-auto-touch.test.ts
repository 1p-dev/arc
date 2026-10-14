/**
 * The Flow Runtime v4 outbound auto-touch: when the assistant writes a
 * non-empty message on a session that owns open pending asks, their idle
 * deadlines reset. It used to ride the session-index before_message_write
 * hook; it is the dispatcher's own observer now, beside the inbound counterpart
 * (plugin-migration chunk 09, the cut of the 09 -> 17 import).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const asks = vi.hoisted(() => ({
  listOpenAsksForMediator: vi.fn((): Array<{ correlationId: string }> => []),
  touchIdleDeadline: vi.fn(),
}));

vi.mock("../../runtime/src/flowdown/runtime/pending-asks.js", async (importOriginal) => ({
  // importOriginal plus two overrides: the observer must reach the real
  // module's neighbours untouched, and these two are what it acts through.
  ...(await importOriginal<Record<string, unknown>>()),
  listOpenAsksForMediator: asks.listOpenAsksForMediator,
  touchIdleDeadline: asks.touchIdleDeadline,
}));

import { startDispatcher } from "../../runtime/src/gateway/player-one-registrations/runtime/dispatcher.js";

type Hook = (event: unknown, ctx: unknown) => unknown;

function install() {
  const hooks = new Map<string, Hook[]>();
  const logger = { info: vi.fn(), warn: vi.fn() };
  startDispatcher({
    on(name: string, handler: Hook) {
      hooks.set(name, [...(hooks.get(name) ?? []), handler]);
    },
    logger,
  } as never);
  return { hooks, logger };
}

const STARTED = "__dispatcherV4Started";

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  asks.listOpenAsksForMediator.mockReturnValue([]);
  delete (globalThis as Record<string, unknown>)[STARTED];
});

afterEach(() => {
  delete (globalThis as Record<string, unknown>)[STARTED];
  vi.useRealTimers();
});

describe("dispatcher outbound auto-touch", () => {
  it("registers one before_message_write observer that touches every open ask on an assistant write", () => {
    const { hooks } = install();
    const observers = hooks.get("before_message_write") ?? [];
    expect(observers).toHaveLength(1);
    asks.listOpenAsksForMediator.mockReturnValue([{ correlationId: "ask-1" }, { correlationId: "ask-2" }]);

    const outcome = observers[0](
      { message: { role: "assistant", content: [{ type: "text", text: "Here you go." }] } },
      { sessionKey: "agent:main:aa:host" },
    );

    expect(outcome).toBeUndefined();
    expect(asks.listOpenAsksForMediator).toHaveBeenCalledWith("agent:main:aa:host");
    expect(asks.touchIdleDeadline.mock.calls).toEqual([["ask-1"], ["ask-2"]]);
  });

  it("ignores user writes, empty assistant writes and writes without a session", () => {
    const { hooks } = install();
    const observer = (hooks.get("before_message_write") ?? [])[0];
    observer({ message: { role: "user", content: "hello" } }, { sessionKey: "agent:main:aa:host" });
    observer({ message: { role: "assistant", content: "   " } }, { sessionKey: "agent:main:aa:host" });
    observer({ message: { role: "assistant", content: [{ type: "image" }] } }, { sessionKey: "agent:main:aa:host" });
    observer({ message: { role: "assistant", content: "text" } }, {});
    observer({}, { sessionKey: "agent:main:aa:host" });
    expect(asks.listOpenAsksForMediator).not.toHaveBeenCalled();
    expect(asks.touchIdleDeadline).not.toHaveBeenCalled();
  });

  it("logs a failing touch and never lets it reach the write", () => {
    const { hooks, logger } = install();
    const observer = (hooks.get("before_message_write") ?? [])[0];
    asks.listOpenAsksForMediator.mockImplementation(() => {
      throw new Error("asks table locked");
    });
    expect(() =>
      observer({ message: { role: "assistant", content: "done" } }, { sessionKey: "agent:main:aa:host" }),
    ).not.toThrow();
    expect(logger.warn).toHaveBeenCalledWith("[runtime auto-touch] outbound: asks table locked");
  });
});
