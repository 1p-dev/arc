import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { checkCronDeliveryResolvable } from "./delivery-preflight.js";
import type { CronJob } from "./types.js";

const CFG = { channels: {} } as PlayerOneConfig;
const AGENT_ID = "main";

function job(overrides: Partial<CronJob>): Parameters<typeof checkCronDeliveryResolvable>[0]["job"] {
  return {
    payload: { kind: "agentTurn", message: "summarise the week" },
    ...overrides,
  } as CronJob;
}

function resolverReturning(result: { ok: boolean; message?: string }) {
  return vi.fn(async () =>
    result.ok
      ? ({ ok: true, channel: "telegram", to: "12345", mode: "explicit" } as const)
      : ({
          ok: false,
          mode: "implicit",
          error: new Error(result.message ?? "no channel"),
        } as const),
  ) as unknown as Parameters<typeof checkCronDeliveryResolvable>[0]["resolveTarget"];
}

describe("checkCronDeliveryResolvable", () => {
  it("refuses a named destination that cannot resolve, quoting the resolver", async () => {
    const resolveTarget = resolverReturning({
      ok: false,
      message: "Channel is required when multiple channels are configured: telegram, email",
    });

    const result = await checkCronDeliveryResolvable({
      cfg: CFG,
      agentId: AGENT_ID,
      job: job({ delivery: { mode: "announce", to: "12345" }, sessionTarget: "isolated" }),
      resolveTarget,
    });

    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error("expected the task to be refused");
    }
    expect(result.reason).toContain("nowhere to deliver");
    expect(result.reason).toContain("multiple channels are configured");
  });

  it("keeps an unnamed task's answers in its run history when its chat cannot receive them", async () => {
    // An isolated task asked for in the web chat with no destination: never
    // refused, nothing sent, and the rest of what it set is kept.
    const resolveTarget = resolverReturning({ ok: false, message: "the conversation cannot receive one" });
    const failureDestination = { channel: "email" as const, to: "ops@example.com" };

    const result = await checkCronDeliveryResolvable({
      cfg: CFG,
      agentId: AGENT_ID,
      job: job({
        delivery: { mode: "announce", bestEffort: true, failureDestination },
        sessionTarget: "isolated",
        sessionKey: "agent:main:main",
      }),
      resolveTarget,
    });

    expect(result).toEqual({ ok: true, delivery: { mode: "none", bestEffort: true, failureDestination } });
  });

  it("leaves an unnamed task's delivery alone when its own conversation resolves", async () => {
    const result = await checkCronDeliveryResolvable({
      cfg: CFG,
      agentId: AGENT_ID,
      job: job({ delivery: { mode: "announce" }, sessionKey: "agent:main:telegram:direct:7" }),
      resolveTarget: resolverReturning({ ok: true }),
    });

    expect(result).toEqual({ ok: true });
  });

  it("asks for a bound-session target when the task named none", async () => {
    // #532: an unnamed task must not be allowed to resolve against whatever
    // conversation the agent last spoke in, so the preflight has to ask the
    // resolver the same narrow question dispatch will ask.
    const resolveTarget = resolverReturning({ ok: true });

    await checkCronDeliveryResolvable({
      cfg: CFG,
      agentId: AGENT_ID,
      job: job({ delivery: { mode: "announce" }, sessionKey: "agent:main:telegram:7" }),
      resolveTarget,
    });

    expect(resolveTarget).toHaveBeenCalledWith(
      CFG,
      AGENT_ID,
      expect.objectContaining({
        implicitTargetScope: "bound-session",
        sessionKey: "agent:main:telegram:7",
      }),
    );
  });

  it("lets a named target resolve the ordinary way", async () => {
    const resolveTarget = resolverReturning({ ok: true });

    const result = await checkCronDeliveryResolvable({
      cfg: CFG,
      agentId: AGENT_ID,
      job: job({ delivery: { mode: "announce", channel: "telegram", to: "12345" } }),
      resolveTarget,
    });

    expect(result.ok).toBe(true);
    expect(resolveTarget).toHaveBeenCalledWith(
      CFG,
      AGENT_ID,
      expect.objectContaining({ implicitTargetScope: "any-recent-conversation" }),
    );
  });

  it("has nothing to check when the task delivers nowhere", async () => {
    const resolveTarget = resolverReturning({ ok: false });

    const result = await checkCronDeliveryResolvable({
      cfg: CFG,
      agentId: AGENT_ID,
      job: job({ delivery: { mode: "none" } }),
      resolveTarget,
    });

    expect(result.ok).toBe(true);
    expect(resolveTarget).not.toHaveBeenCalled();
  });

  it("leaves webhook delivery to its own URL validation", async () => {
    const resolveTarget = resolverReturning({ ok: false });

    const result = await checkCronDeliveryResolvable({
      cfg: CFG,
      agentId: AGENT_ID,
      job: job({ delivery: { mode: "webhook", to: "https://example.invalid/hook" } }),
      resolveTarget,
    });

    expect(result.ok).toBe(true);
    expect(resolveTarget).not.toHaveBeenCalled();
  });

  it("posts an unnamed isolated task into the person's web chat it was made in, by that chat's own key", async () => {
    const readChat = vi.fn((sessionKey: string) => ({ state: "ok" as const, sessionKey: sessionKey.toLowerCase() }));

    const result = await checkCronDeliveryResolvable({
      cfg: CFG,
      agentId: AGENT_ID,
      job: job({ delivery: { mode: "announce" }, sessionTarget: "isolated", sessionKey: "agent:main:MAIN" }),
      resolveTarget: resolverReturning({ ok: false, message: "the conversation cannot receive one" }),
      readChat,
    });

    expect(readChat).toHaveBeenCalledWith("agent:main:MAIN");
    expect(result).toEqual({ ok: true, delivery: { mode: "chat", sessionKey: "agent:main:main" } });
  });

  it("gives a chat delivery only to an isolated run: a task bound to its chat already answers there", async () => {
    const readChat = vi.fn((sessionKey: string) => ({ state: "ok" as const, sessionKey }));

    const result = await checkCronDeliveryResolvable({
      cfg: CFG,
      agentId: AGENT_ID,
      job: job({
        delivery: { mode: "announce" },
        sessionTarget: "session:agent:main:main",
        sessionKey: "agent:main:main",
      }),
      resolveTarget: resolverReturning({ ok: false }),
      readChat,
    });

    expect(result).toEqual({ ok: true, delivery: { mode: "none" } });
    expect(readChat).not.toHaveBeenCalled();
  });

  it("keeps the answers in the run history when the chat cannot be read", async () => {
    const result = await checkCronDeliveryResolvable({
      cfg: CFG,
      agentId: AGENT_ID,
      job: job({ delivery: { mode: "announce" }, sessionTarget: "isolated", sessionKey: "agent:main:main" }),
      resolveTarget: resolverReturning({ ok: false }),
      readChat: () => {
        throw new Error("catalogue unavailable");
      },
    });

    expect(result).toEqual({ ok: true, delivery: { mode: "none" } });
  });

  it("refuses a chat delivery for a task made in no chat", async () => {
    const result = await checkCronDeliveryResolvable({
      cfg: CFG,
      agentId: AGENT_ID,
      job: job({ delivery: { mode: "chat" }, sessionTarget: "isolated" }),
      readChat: (sessionKey) => ({ state: "ok", sessionKey }),
    });

    expect(result.ok).toBe(false);
  });

  it("does not ask dispatch to deliver a chat-created task at all", async () => {
    // The chat is the destination: no delivery object, nothing to resolve, and
    // so no failed run for a delivery nobody requested (#482).
    const resolveTarget = resolverReturning({ ok: false });

    const result = await checkCronDeliveryResolvable({
      cfg: CFG,
      agentId: AGENT_ID,
      job: job({ sessionTarget: "session:agent:main:webchat:abc" }),
      resolveTarget,
    });

    expect(result.ok).toBe(true);
    expect(resolveTarget).not.toHaveBeenCalled();
  });
});
