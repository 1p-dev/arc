import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../a2a/a2a.test-helpers.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { requireNarrowing } from "./authority.js";
import {
  addShareDocuments,
  answerShareRequest,
  askToJoin,
  createShare,
  endShare,
  leaveShare,
  removeShareMember,
  rotateShareLink,
} from "./service.js";
import { ownerShareRow } from "./sharing.test-helpers.js";
import { insertShare } from "./store.js";
import type { ShareAuthority } from "./types.js";

let env: A2aTestEnvironment;

beforeEach(() => {
  env = createA2aTestEnvironment("sharing-authority-");
});

afterEach(() => {
  env.dispose();
});

const AGENT: ShareAuthority = { kind: "agent", agentId: "general", sessionKey: "agent:general:dashboard:owner-chat" };
const NON_PERSON: ShareAuthority = { kind: "operator", connection: { personDriven: false } };
const DECISION: ShareAuthority = { kind: "decision", requestId: "decision-1" };

function rowCounts(): Record<string, number> {
  const db = getPlayerOneDb();
  const count = (table: string) => Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
  return { shares: count("shares"), requests: count("share_requests"), documents: count("share_documents") };
}

const WIDENING_CALLS: ReadonlyArray<[string, (authority: ShareAuthority) => Promise<{ ok: boolean; code?: string }>]> =
  [
    [
      "createShare",
      (authority) =>
        createShare(authority, { sessionKey: "agent:general:dashboard:x", kind: "files", documents: [{ tabId: "t" }] }),
    ],
    ["addShareDocuments", (authority) => addShareDocuments(authority, { shareId: "s", tabs: [{ tabId: "t" }] })],
    ["askToJoin", (authority) => askToJoin(authority, { link: "https://owner.example/__a2a__/join/token" })],
  ];

describe("widening needs a person or an approved card", () => {
  it.each(WIDENING_CALLS)("%s refuses an agent and a non-person connection and writes nothing", async (_name, call) => {
    const before = rowCounts();
    for (const authority of [AGENT, NON_PERSON]) {
      expect(await call(authority)).toMatchObject({ ok: false, code: "authority_refused" });
    }
    expect(rowCounts()).toEqual(before);
  });

  it.each(WIDENING_CALLS)("%s lets a decision through the gate", async (_name, call) => {
    expect(await call(DECISION)).not.toMatchObject({ code: "authority_refused" });
  });
});

describe("a join request is answered by a person alone", () => {
  it.each([
    ["an agent", AGENT],
    ["a non-person connection", NON_PERSON],
    ["an approved decision", DECISION],
  ])("refuses %s", async (_label, authority) => {
    expect(await answerShareRequest(authority, { requestId: "r", answer: "approve" })).toMatchObject({
      ok: false,
      code: "authority_refused",
    });
  });
});

describe("an agent narrows only its own chat's share", () => {
  it.each([
    ["endShare", (a: ShareAuthority, shareId: string) => endShare(a, { shareId })],
    ["rotateShareLink", (a: ShareAuthority, shareId: string) => rotateShareLink(a, { shareId })],
    ["leaveShare", (a: ShareAuthority, shareId: string) => leaveShare(a, { shareId })],
    [
      "removeShareMember",
      (a: ShareAuthority, shareId: string) => removeShareMember(a, { shareId, participantId: "p" }),
    ],
  ])("%s refuses another chat's agent and admits the share chat's own", async (_name, call) => {
    const row = ownerShareRow();
    await insertShare(row);
    const stranger: ShareAuthority = { kind: "agent", agentId: "general", sessionKey: "agent:general:dashboard:other" };
    expect(await call(stranger, row.shareId)).toMatchObject({ ok: false, code: "authority_refused" });
    expect(await call(AGENT, row.shareId)).not.toMatchObject({ code: "authority_refused" });
    expect(await call(NON_PERSON, row.shareId)).not.toMatchObject({ code: "authority_refused" });
  });
});

describe("the main agent, or the agent that published it, may narrow an agent-kind share", () => {
  const writerElsewhere: ShareAuthority = {
    kind: "agent",
    agentId: "writer",
    sessionKey: "agent:writer:dashboard:any-chat",
  };
  const publicLink = { kind: "agent" as const, agentId: "writer", localSessionKey: null, askedFromSessionKey: null };

  it("admits the published agent from any of its chats", () => {
    expect(requireNarrowing(writerElsewhere, publicLink)).toEqual({ ok: true });
  });

  it("admits the main agent, which holds the share tool the sandboxed published agent does not", () => {
    const main: ShareAuthority = { kind: "agent", agentId: "main", sessionKey: "agent:main:dashboard:any-chat" };
    expect(requireNarrowing(main, publicLink)).toEqual({ ok: true });
  });

  it.each([
    ["another agent", { kind: "agent", agentId: "general", sessionKey: "agent:general:dashboard:x" }],
    ["an agent with no id", { kind: "agent", agentId: "", sessionKey: "agent::dashboard:x" }],
  ] as const)("refuses %s", (_label, authority) => {
    expect(requireNarrowing(authority, publicLink)).toMatchObject({ ok: false, code: "authority_refused" });
    expect(requireNarrowing(authority, { ...publicLink, agentId: "" })).toMatchObject({ ok: false });
  });

  it.each(["files", "chat"] as const)(
    "never admits a %s share's agent by id alone, from a chat that is not its own",
    (kind) => {
      const bound = { kind, agentId: "writer", localSessionKey: "agent:writer:dashboard:share-chat" };
      const main: ShareAuthority = { kind: "agent", agentId: "main", sessionKey: "agent:main:dashboard:any-chat" };
      expect(requireNarrowing(writerElsewhere, bound)).toMatchObject({ ok: false, code: "authority_refused" });
      expect(requireNarrowing(main, bound)).toMatchObject({ ok: false, code: "authority_refused" });
    },
  );
});
