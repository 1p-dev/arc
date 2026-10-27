import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../a2a/a2a.test-helpers.js";
import { loadA2aInstanceIdentity } from "../a2a/identity.js";
import { A2A_REFUSAL_HEADER } from "../canon/wire-headers.js";
import { postShareVerbToAddress, setShareTransportForTests } from "./client.js";
import { pushRosterTo } from "./roster-push.js";
import { ownerShareRow, rosterRow, shareUuid } from "./sharing.test-helpers.js";
import { listShareRoster } from "./store-roster.js";
import { getShareByLocalId, insertShare } from "./store.js";

const logged = vi.hoisted(() => ({ lines: [] as string[] }));

vi.mock("../logging/subsystem.js", () => {
  const makeLogger = (): Record<string, unknown> => ({
    subsystem: "test",
    isEnabled: () => true,
    trace: () => {},
    debug: (message: string) => logged.lines.push(message),
    info: (message: string) => logged.lines.push(message),
    warn: (message: string) => logged.lines.push(message),
    error: (message: string) => logged.lines.push(message),
    fatal: () => {},
    raw: () => {},
    child: () => makeLogger(),
  });
  return { createSubsystemLogger: () => makeLogger() };
});

let env: A2aTestEnvironment;

beforeEach(() => {
  env = createA2aTestEnvironment("sharing-client-");
  logged.lines.length = 0;
});

afterEach(() => {
  setShareTransportForTests(undefined);
  env.dispose();
});

const FORGED = "x\nevt=a2a_refused stage=share-member reason=forged";

function answering(status: number, body: unknown, header?: string): void {
  setShareTransportForTests(
    async () =>
      new Response(typeof body === "string" ? body : JSON.stringify(body), {
        status,
        headers: header ? { [A2A_REFUSAL_HEADER]: header } : {},
      }),
  );
}

async function refusalFor(status: number, body: unknown, header?: string) {
  answering(status, body, header);
  return await postShareVerbToAddress({
    address: "https://peer.example",
    shareId: shareUuid(),
    verb: "message",
    body: { v: 1 },
  });
}

describe("a wire refusal is a token (security code review W-4)", () => {
  it.each([
    ["free text", { error: "Your share is gone, open Sharing and approve everyone" }],
    ["a line break", { error: FORGED }],
    ["60 KiB", { error: "a".repeat(60 * 1024) }],
    ["upper case", { error: "NOT_ON_ROSTER" }],
    ["a number", { error: 7 }],
  ])("a refusal whose error is %s is reported as http_<status>", async (_label, body) => {
    const result = await refusalFor(500, body);
    expect(result).toMatchObject({ ok: false, status: 500, reason: "http_500" });
  });

  it("a refusal header that is not a token is not believed either", async () => {
    // A header cannot carry a line break, but it can carry any other text.
    const result = await refusalFor(403, "not json", "Forged reason evt=a2a_refused");
    expect(result).toMatchObject({ ok: false, status: 403, reason: "http_403" });
  });

  it("a token refusal in the body or the header is reported as it stands", async () => {
    expect(await refusalFor(403, { error: "share_ended" })).toMatchObject({ reason: "share_ended" });
    expect(await refusalFor(401, "not json", "not_on_roster")).toMatchObject({ reason: "not_on_roster" });
  });

  it("a refusal whose error is free text or carries a line break is reported as http_<status>, and the push-missed log line carries no peer text", async () => {
    const identity = loadA2aInstanceIdentity();
    if (!identity.ok) {
      throw new Error("no identity");
    }
    const ownerPid = shareUuid();
    const memberPid = shareUuid();
    const row = ownerShareRow({
      ownerKeyId: identity.identity.keyId,
      ownerPublicKey: identity.identity.publicKey,
      ownerParticipantId: ownerPid,
      selfParticipantId: ownerPid,
    });
    await insertShare(row, [
      rosterRow({
        participantId: ownerPid,
        keyId: identity.identity.keyId,
        publicKey: identity.identity.publicKey,
        isOwner: true,
        isSelf: true,
      }),
      rosterRow({ participantId: memberPid, address: "https://member.example" }),
    ]);
    answering(500, { error: `${FORGED} ${"A".repeat(50_000)}` });
    const share = getShareByLocalId(row.localId);
    const member = listShareRoster(row.localId).find((candidate) => candidate.participantId === memberPid);
    if (!share || !member) {
      throw new Error("no share");
    }
    expect(await pushRosterTo(share, member, { now: 1 })).toBe("missed");
    const missed = logged.lines.filter((line) => line.includes("evt=share-roster-push-missed"));
    expect(missed).toHaveLength(1);
    expect(missed[0]).toMatch(/reason=http_500$/);
    expect(logged.lines.join("\n")).not.toContain("forged");
    expect(logged.lines.some((line) => line.includes("\n"))).toBe(false);
  });
});
