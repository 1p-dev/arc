/**
 * Review of PR #176 (T-ha-m2): a send whose target session's origin cannot be
 * read. The delivery reads that turn as unstamped (`resolveTurnOrigin`,
 * `unreadable`) and refuses it, so the send must refuse it too.
 */

import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";

vi.mock("../../sessions/session-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/session-origin.js")>()),
  noticeOriginForSession: () => "operator",
  readSessionNoticeOrigin: () => "operator",
  readSessionOrigin: () => {
    throw new Error("store unreadable");
  },
}));

const { harnessTargetRefusal, harnessTurnOutsideRefusal } = await import("./drive.js");
const { resolveTurnOrigin } = await import("../../sessions/message-origin.js");

const HARNESS = "agent:claude:acp:11111111-1111-4111-8111-111111111111";
const cfg = { agents: { list: [{ id: "main" }] } } as unknown as PlayerOneConfig;
const operator = { origin: "operator" as const, passedOn: false };

describe("a send to a harness whose session origin is unreadable", () => {
  it("is refused at the delivery", () => {
    const delivered = resolveTurnOrigin({
      unreadable: true,
      messageOrigin: "operator",
      fromAnotherSession: true,
    } as never);
    expect(harnessTurnOutsideRefusal(HARNESS, delivered)).toBeDefined();
  });

  it("is refused at the send with the default deps", async () => {
    const refusal = await harnessTargetRefusal({
      cfg,
      targetSessionKey: HARNESS,
      sender: { sessionKey: "agent:main:main", sandboxed: false, origin: operator },
    });
    expect(refusal).toContain("Nothing was sent.");
  });
});
