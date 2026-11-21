/**
 * A message to a coding harness meets the guards its start meets
 * (`harness-permissions/drive.ts`): a sandboxed sender, a turn from outside and a turn
 * that may not reach the operator's devices are refused before anything is
 * delivered, and a target that is no harness is left to the other checks.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { resetRunTurnOriginsForTest } from "../turn-origin.js";

const hosted = vi.hoisted(() => ({ chats: new Set<string>() }));

vi.mock("../../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: (sessionKey: string) => (hosted.chats.has(sessionKey) ? { sessionKey } : undefined),
}));

vi.mock("../../sessions/session-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/session-origin.js")>()),
  noticeOriginForSession: () => "operator",
}));

const { harnessTargetRefusal } = await import("./drive.js");

const HARNESS = "agent:claude:acp:11111111-1111-4111-8111-111111111111";
const SENDER = "agent:main:main";
const cfg = {
  agents: { list: [{ id: "main" }, { id: "support", sandbox: { mode: "all" } }] },
} as unknown as PlayerOneConfig;
const operator = { origin: "operator" as const, passedOn: false };

afterEach(() => {
  hosted.chats.clear();
  resetRunTurnOriginsForTest();
});

describe("a message to a coding harness", () => {
  it("goes ahead from the operator's own turn", () => {
    expect(
      harnessTargetRefusal({
        cfg,
        targetSessionKey: HARNESS,
        sender: { sessionKey: SENDER, sandboxed: false, origin: operator },
      }),
    ).toBeUndefined();
  });

  it("is refused from a sandboxed session, as the sender states it or as its agent is", () => {
    const stated = harnessTargetRefusal({
      cfg,
      targetSessionKey: HARNESS,
      sender: { sessionKey: SENDER, sandboxed: true, origin: operator },
    });
    const byAgent = harnessTargetRefusal({
      cfg,
      targetSessionKey: HARNESS,
      sender: { sessionKey: "agent:support:main", sandboxed: false, origin: operator },
    });
    for (const refusal of [stated, byAgent]) {
      expect(refusal).toContain("A sandboxed session cannot message a coding harness");
    }
  });

  it.each([
    ["a contact's turn", { origin: "contact" as const, passedOn: false }],
    ["another instance's turn", { origin: "remote" as const, passedOn: true }],
    ["an app's turn", { origin: "api" as const, passedOn: false }],
    ["a scheduled job's turn", { origin: "cron" as const, passedOn: true }],
    ["a turn nothing stamped", { passedOn: true }],
  ])("is refused from %s", (_name, origin) => {
    const refusal = harnessTargetRefusal({
      cfg,
      targetSessionKey: HARNESS,
      sender: { sessionKey: SENDER, sandboxed: false, origin },
    });
    expect(refusal).toContain("only a turn from inside this installation");
  });

  it("is refused from a chat someone outside started, even in the operator's own turn", () => {
    const hostedChat = "agent:main:a2a:hosted-1";
    hosted.chats.add(hostedChat);
    const refusal = harnessTargetRefusal({
      cfg,
      targetSessionKey: HARNESS,
      sender: { sessionKey: hostedChat, sandboxed: false, origin: operator },
    });
    expect(refusal).toContain("may not message a coding harness");
  });

  it("is left to the other checks when the target is no harness", () => {
    expect(
      harnessTargetRefusal({
        cfg,
        targetSessionKey: "agent:worker:subagent:w-1",
        sender: { sessionKey: SENDER, sandboxed: true, origin: { passedOn: true } },
      }),
    ).toBeUndefined();
  });
});
