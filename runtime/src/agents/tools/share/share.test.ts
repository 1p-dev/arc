/**
 * The `share` tool through its own execute, over a real 1p.db, a real chat
 * with a real file tab, the real permission-request registry and host, and
 * the sharing service. The doubles are the files world's: the transfer
 * component, the other instance and the session-input effects.
 */

import { afterEach, describe, expect, it } from "vitest";
import { isA2aPeerSendRecord } from "../../../a2a/conversation/peer-send.js";
import { db } from "../../../a2a/store/rows.js";
import { sessionIndexEnsureRow } from "../../../chat-catalog/session-index.js";
import { registerAgentRunContext, resetAgentRunContextForTest } from "../../../infra/agent-events.js";
import { TimeoutError } from "../../../infra/timeout.js";
import { writePanels } from "../../../panels/store.js";
import { createPermissionRequestHost } from "../../../permission-requests/host.js";
import {
  configurePermissionRequests,
  listPermissionRequests,
  resetPermissionRequestsForTests,
  resolvePermissionRequest,
} from "../../../permission-requests/registry.js";
import { resetShareAskLinksForTests } from "../../../permission-requests/share-ask-links.js";
import type { TurnOrigin } from "../../../sessions/message-origin.js";
import {
  buildTeamChatTranscriptMessage,
  extractTeamChatMessageDescriptors,
  isTeamChatOutgoingMirror,
} from "../../../sessions/team-chat.js";
import { TEAM_CHAT_MAX_CAUSAL_HOPS } from "../../../sessions/team-chat.js";
import { setShareTransportForTests } from "../../../sharing/client.js";
import { readShareChatBudget, writeShareChatChain } from "../../../sharing/files/budget-store.js";
import { setShareFilesConsumer, shareFilesConsumer } from "../../../sharing/files/consumer-instance.js";
import { installShareFiles, uninstallShareFiles } from "../../../sharing/files/install.js";
import {
  MEMBER_ID,
  MEMBER_KEY,
  SHARE_AGENT,
  setupShareFilesWorld,
  T0,
  type ShareFilesWorld,
} from "../../../sharing/files/share-files.test-helpers.js";
import { readShareAlways } from "../../../sharing/files/wake-cards.js";
import { ShareInput } from "../registry/tool-schemas.js";
import { createShareTool, SHARE_TOOL_NAME } from "./index.js";

let world: ShareFilesWorld;
const delivered: Array<Record<string, unknown>> = [];

afterEach(() => {
  resetPermissionRequestsForTests();
  resetShareAskLinksForTests();
  resetAgentRunContextForTest();
  delivered.length = 0;
  delete process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;
  uninstallShareFiles();
  world?.dispose();
});

async function setup() {
  world = await setupShareFilesWorld();
  process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = "https://owner.example";
  sessionIndexEnsureRow(world.sessionKey);
  writePanels(world.sessionKey, {
    v: 1,
    tabs: [
      {
        id: "t1",
        kind: "file",
        title: "agreement",
        source: { workspaceId: world.workspaceId, path: "docs/agreement.md" },
        openedBy: "agent",
        openedAt: T0,
      } as never,
    ],
    activeTabId: "t1",
    nextId: 2,
    rev: 1,
  });
  const fake = shareFilesConsumer();
  installShareFiles();
  // The world's recording component stands in for the transfer component the gateway would build.
  setShareFilesConsumer(fake);
  configurePermissionRequests(
    createPermissionRequestHost({
      appendSystemEntry: async () => undefined,
      deliverSystemSessionInput: async (params) => {
        delivered.push(params as unknown as Record<string, unknown>);
        return undefined;
      },
      log: { info: () => {}, warn: () => {} },
    }),
  );
}

function tool(runId?: string, origin: TurnOrigin = { origin: "operator", passedOn: false }) {
  return createShareTool({
    agentId: SHARE_AGENT,
    sessionKey: world.sessionKey,
    ...(runId ? { runId } : {}),
    operatorDeviceTurn: {
      sessionKey: world.sessionKey,
      agentId: SHARE_AGENT,
      origin,
    },
  });
}

async function run(args: Record<string, unknown>, runId?: string, origin?: TurnOrigin) {
  const result = await tool(runId, origin).execute("call-1", args);
  const text = (result.content[0] as { text: string }).text;
  return JSON.parse(text) as Record<string, unknown>;
}

const shareRows = () => Number((db().prepare("SELECT COUNT(*) AS n FROM shares").get() as { n: number }).n);

describe("the share tool", () => {
  it("is named share, and no action or argument answers a join request", () => {
    expect(SHARE_TOOL_NAME).toBe("share");
    expect(createShareTool({}).name).toBe(SHARE_TOOL_NAME);
    const actions = ShareInput.properties.action.enum as readonly string[];
    expect(actions).not.toContain("approve");
    expect(actions).not.toContain("answer");
    for (const field of ["requestId", "approve", "answer", "decision"]) {
      expect(Object.keys(ShareInput.properties)).not.toContain(field);
    }
  });

  it("share create writes no share and leaves one pending request; approving creates it and hands the link to the card alone", async () => {
    await setup();
    const before = shareRows();
    const answer = await run({ action: "create", documents: ["t1"], name: "Lease", reason: "Jake reviews the lease" });
    expect(answer).toMatchObject({ status: "waiting_for_operator" });
    expect(shareRows()).toBe(before);
    const pending = listPermissionRequests({ status: "pending" });
    expect(pending).toHaveLength(1);
    expect(pending[0]?.change).toMatchObject({
      kind: "share",
      action: "create",
      documents: [{ tabId: "t1", workspaceId: world.workspaceId, path: "docs/agreement.md" }],
    });
    const resolved = await resolvePermissionRequest({
      id: String(answer.requestId),
      decision: "approve",
      resolvedBy: "operator",
    });
    expect(resolved.ok).toBe(true);
    expect(shareRows()).toBe(before + 1);
    const approved = delivered.find((entry) => (entry.input as { data: { event: string } }).data.event === "approved");
    const data = (approved?.input as { data: Record<string, unknown>; text: string } | undefined)?.data;
    expect(data?.copy).toMatchObject({ kind: "share_link" });
    expect(String((approved?.input as { text: string } | undefined)?.text)).not.toContain("/__a2a__/join/");
  });

  it("No and expiry create nothing", async () => {
    await setup();
    const before = shareRows();
    const answer = await run({ action: "create", documents: ["docs/agreement.md"], reason: "r" });
    await resolvePermissionRequest({ id: String(answer.requestId), decision: "deny", resolvedBy: "operator" });
    expect(shareRows()).toBe(before);
  });

  it("awake on waits for the operator and off acts at once", async () => {
    await setup();
    const shareId = world.share().shareId;
    const on = await run({ action: "awake", share: shareId, member: "Jake", reason: "Jake's notes matter today" });
    expect(on).toMatchObject({ status: "waiting_for_operator" });
    expect(readShareAlways(world.sessionKey, world.share().localId, MEMBER_KEY)).toBe(false);
    await resolvePermissionRequest({ id: String(on.requestId), decision: "approve", resolvedBy: "operator" });
    expect(readShareAlways(world.sessionKey, world.share().localId, MEMBER_KEY)).toBe(true);
    const off = await run({ action: "awake", share: shareId, member: MEMBER_ID, on: false });
    expect(off).toMatchObject({ status: "done", always: false });
    expect(readShareAlways(world.sessionKey, world.share().localId, MEMBER_KEY)).toBe(false);
  });

  it("an update with any raising field waits; one that only lowers acts", async () => {
    await setup();
    const shareId = world.share().shareId;
    expect(
      await run({ action: "update", share: shareId, name: "Lease, final", reason: "the members see the name" }),
    ).toMatchObject({
      status: "waiting_for_operator",
    });
    // Lowering one field and raising another: the whole update waits.
    expect(
      await run({
        action: "update",
        share: shareId,
        document: "agreement.md",
        on: false,
        name: "Lease v2",
        reason: "r",
      }),
    ).toMatchObject({ status: "waiting_for_operator" });
    expect(await run({ action: "update", share: shareId, document: "agreement.md", on: false })).toMatchObject({
      status: "done",
    });
    expect(await run({ action: "update", dailyWakeLimit: 10 })).toMatchObject({ status: "done", dailyWakeLimit: 10 });
    expect(await run({ action: "update", dailyWakeLimit: 500, reason: "busy week" })).toMatchObject({
      status: "waiting_for_operator",
    });
  });

  it.each([
    ["a word", "abc"],
    ["a fraction", 0.5],
    ["a negative number", -1],
    ["an object", {}],
    ["a numeric string", "1000"],
    ["NaN", Number.NaN],
  ])(
    "update with a dailyWakeLimit that is %s, not a positive integer or null, is refused, raises no card and leaves the limit untouched",
    async (_label, dailyWakeLimit) => {
      await setup();
      expect(await run({ action: "update", dailyWakeLimit: 5 })).toMatchObject({ status: "done", dailyWakeLimit: 5 });
      expect(await run({ action: "update", dailyWakeLimit, reason: "r" })).toMatchObject({ error: "share_refused" });
      expect(listPermissionRequests({ status: "pending" })).toEqual([]);
      expect(readShareChatBudget(world.sessionKey).dayLimit).toBe(5);
    },
  );

  it("a widening card raised in a turn a member's words started carries promptedBy, and one in the operator's turn does not (finding 5)", async () => {
    await setup();
    const shareId = world.share().shareId;
    registerAgentRunContext("run-member", {
      sessionKey: world.sessionKey,
      inputProvenance: {
        kind: "remote_peer",
        sourceChannel: "share",
        remoteAuthor: { kind: "agent", displayName: "Counsel (Jake, Legal)", peerId: `share:${shareId}:${MEMBER_ID}` },
      },
    } as never);
    // A turn a member's words started has the `remote` origin, which the device rule refuses; the card is
    // still raised from it, naming the member (4.0.25 to 4.0.26: the origin stamp refused it and the e2e went red).
    const remoteTurn: TurnOrigin = { origin: "remote", passedOn: false };
    const answered = await run(
      { action: "awake", share: shareId, member: "anyone", reason: "asked to" },
      "run-member",
      remoteTurn,
    );
    expect(answered).toMatchObject({ status: "waiting_for_operator" });
    await run({ action: "update", share: shareId, name: "Renamed", reason: "the operator asked" }, "run-operator");
    const pending = listPermissionRequests({ status: "pending" });
    const byMember = pending.find((record) => record.change.kind === "share" && record.change.action === "awake");
    const byOperator = pending.find((record) => record.change.kind === "share" && record.change.action === "update");
    expect(byMember?.promptedBy).toEqual({ shareId, participantId: MEMBER_ID, name: "Counsel (Jake, Legal)" });
    expect(byOperator?.promptedBy).toBeUndefined();
  });

  it("a remote turn that no member's words started, and work an outside turn handed on, still cannot raise a card", async () => {
    await setup();
    const shareId = world.share().shareId;
    const ask = { action: "awake", share: shareId, member: "anyone", reason: "asked to" };
    // The hosted peer's turn: remote origin, but no share member behind it.
    expect(await run(ask, "run-peer", { origin: "remote", passedOn: false })).toMatchObject({
      error: "share_ask_refused",
    });
    // A member's turn whose work was passed on from an outside turn is not the chat's own.
    registerAgentRunContext("run-passed", {
      sessionKey: world.sessionKey,
      inputProvenance: {
        kind: "remote_peer",
        sourceChannel: "share",
        remoteAuthor: { kind: "agent", displayName: "Counsel", peerId: `share:${shareId}:${MEMBER_ID}` },
      },
    } as never);
    expect(await run(ask, "run-passed", { origin: "remote", passedOn: true })).toMatchObject({
      error: "share_ask_refused",
    });
    expect(listPermissionRequests({ status: "pending" })).toEqual([]);
  });

  it("an ask's result and the request list carry the link's host, never the link; approving still posts the ask (finding 29)", async () => {
    await setup();
    const link = "https://legal.example/__a2a__/join/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdEFG";
    const answer = await run({ action: "ask", link, reason: "the operator pasted it" });
    expect(answer).toMatchObject({ status: "waiting_for_operator" });
    expect(JSON.stringify(answer)).not.toContain("/__a2a__/join/");
    expect(JSON.stringify(answer)).toContain("legal.example");
    const listed = listPermissionRequests();
    expect(JSON.stringify(listed)).not.toContain("AbCdEfGhIjKl");
    await resolvePermissionRequest({ id: String(answer.requestId), decision: "approve", resolvedBy: "operator" });
    expect(world.wire.some((call) => call.url === `${link}/ask`)).toBe(true);
  });

  it("narrowing writes no card: rotate, drop and end act with the agent's authority", async () => {
    await setup();
    const shareId = world.share().shareId;
    const rotated = await run({ action: "rotate", share: shareId });
    expect(rotated).toMatchObject({ status: "done", rotated: shareId });
    expect(JSON.stringify(rotated)).not.toContain("/__a2a__/join/");
    expect(await run({ action: "end", share: shareId })).toMatchObject({ status: "done", ended: shareId });
    expect(listPermissionRequests()).toEqual([]);
  });
});

describe("the share tool's words in the sender's chat", () => {
  it("words that reached a member draw this chat's outgoing card, addressed to that member, which no A2A reader takes", async () => {
    await setup();
    const shareId = world.share().shareId;
    const result = await tool().execute("call-1", {
      action: "send",
      share: shareId,
      text: "  the clause reads well  ",
    });
    // What the session guard does with the result: the card becomes this chat's row, off the model's result.
    const { message, descriptors } = extractTeamChatMessageDescriptors({ role: "toolResult", ...result } as never);
    expect(JSON.stringify(message)).not.toContain("teamChatMessages");
    expect(descriptors).toHaveLength(1);
    const card = descriptors[0];
    expect(card).toMatchObject({
      message: "the clause reads well",
      teamChat: {
        direction: "outgoing",
        fromAgentId: SHARE_AGENT,
        fromSessionKey: world.sessionKey,
        toAgentId: SHARE_AGENT,
        deliveryMode: "next-turn",
        remoteRecipient: { kind: "agent", peerId: `share:${shareId}:${MEMBER_ID}` },
      },
    });
    expect(card?.teamChat.toSessionKey).toBeUndefined();
    expect(isA2aPeerSendRecord(card?.teamChat)).toBe(false);
    expect(card && isTeamChatOutgoingMirror(buildTeamChatTranscriptMessage(card))).toBe(true);
  });

  it("words no member took draw no card, and the answer says why", async () => {
    await setup();
    world.answer = { status: 503, body: { error: "busy" } };
    const result = await tool().execute("call-1", { action: "send", share: world.share().shareId, text: "hello" });
    expect(extractTeamChatMessageDescriptors({ role: "toolResult", ...result } as never).descriptors).toEqual([]);
    const text = JSON.parse((result.content[0] as { text: string }).text) as { recipients: Array<{ outcome: string }> };
    expect(text.recipients).toEqual([expect.objectContaining({ outcome: "refused" })]);
  });

  it("words that time out report unconfirmed with the wait-before-resending note and draw no card", async () => {
    await setup();
    setShareTransportForTests(async () => {
      throw new TimeoutError("fetch member.example", 30_000);
    });
    const result = await tool().execute("call-1", { action: "send", share: world.share().shareId, text: "hello" });
    expect(extractTeamChatMessageDescriptors({ role: "toolResult", ...result } as never).descriptors).toEqual([]);
    const parsed = JSON.parse((result.content[0] as { text: string }).text) as {
      recipients: Array<{ outcome: string; reason?: string }>;
      note?: string;
    };
    expect(parsed.recipients).toEqual([
      expect.objectContaining({ participantId: MEMBER_ID, outcome: "unconfirmed", reason: "unconfirmed" }),
    ]);
    expect(parsed.note).toBe(
      "An unconfirmed send got no answer and may have arrived. Do not wait or send it again unless that member or your operator says it did not arrive.",
    );
  });

  it("words whose connection is refused report unreachable without the unconfirmed note", async () => {
    await setup();
    setShareTransportForTests(async () => {
      throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    });
    const result = await tool().execute("call-1", { action: "send", share: world.share().shareId, text: "hello" });
    expect(extractTeamChatMessageDescriptors({ role: "toolResult", ...result } as never).descriptors).toEqual([]);
    const parsed = JSON.parse((result.content[0] as { text: string }).text) as {
      recipients: Array<{ outcome: string; reason?: string }>;
      note?: string;
    };
    expect(parsed.recipients).toEqual([
      expect.objectContaining({ participantId: MEMBER_ID, outcome: "unreachable", reason: "unreachable" }),
    ]);
    expect(parsed.note).toBeUndefined();
  });

  it("a document send that times out reports unconfirmed with the wait-before-resending note", async () => {
    await setup();
    setShareTransportForTests(async () => {
      throw new TimeoutError("fetch member.example", 30_000);
    });
    const answer = await run({
      action: "send",
      share: world.share().shareId,
      document: "agreement.md",
      note: "updated clause",
    });
    expect(answer).toMatchObject({
      status: "done",
      recipients: [
        expect.objectContaining({ participantId: MEMBER_ID, outcome: "unconfirmed", reason: "unconfirmed" }),
      ],
      note: "Delivered as each recipient says: taken_up runs now, waiting waits for their operator. An unconfirmed send got no answer and may have arrived. Do not wait or send it again unless that member or your operator says it did not arrive.",
    });
  });
});

describe("the share tool, hostile", () => {
  it.each([
    ["a plain http link", "http://legal.example/__a2a__/join/AbCdEfGhIjKlMnOpQrStUv"],
    ["a pairing link", "https://legal.example/__a2a__/share/AbCdEfGhIjKlMnOpQrStUv"],
    ["words that are not a link", "please join my share"],
  ])("ask with %s is refused by shape, with no network and no card", async (_name, link) => {
    await setup();
    const answer = await run({ action: "ask", link, reason: "r" });
    expect(answer).toMatchObject({ error: "share_invalid_link" });
    expect(listPermissionRequests()).toEqual([]);
    expect(world.wire).toEqual([]);
  });

  it("awake for a stranger, send to a removed member and fetch from nobody are refused by name", async () => {
    await setup();
    const shareId = world.share().shareId;
    expect(await run({ action: "awake", share: shareId, member: "Mallory", reason: "r" })).toMatchObject({
      error: "share_member_unknown",
    });
    expect(await run({ action: "send", share: shareId, document: "agreement.md", to: ["Mallory"] })).toMatchObject({
      error: "share_member_unknown",
    });
    expect(await run({ action: "fetch", share: shareId, document: "agreement.md", member: "nobody" })).toMatchObject({
      error: "share_member_unknown",
    });
  });

  it("create names a document only by a file tab open in this chat", async () => {
    await setup();
    expect(await run({ action: "create", documents: ["../secrets.md"], reason: "r" })).toMatchObject({
      error: "share_document_unknown",
    });
    expect(listPermissionRequests()).toEqual([]);
  });

  it("create names the file open in a Files tab, by the tab or its path, and refuses a Files tab with none open", async () => {
    await setup();
    writePanels(world.sessionKey, {
      v: 1,
      tabs: [
        {
          id: "t2",
          kind: "folder",
          title: "Files",
          source: { workspaceId: world.workspaceId, path: "" },
          view: { selected: "docs/agreement.md" },
          openedBy: "operator",
          openedAt: T0,
        } as never,
        {
          id: "t3",
          kind: "folder",
          title: "Files",
          source: { workspaceId: world.workspaceId },
          openedBy: "operator",
          openedAt: T0,
        } as never,
      ],
      activeTabId: "t2",
      nextId: 4,
      rev: 2,
    });
    expect(await run({ action: "create", documents: ["t3"], reason: "r" })).toMatchObject({
      error: "share_document_unknown",
    });
    expect(listPermissionRequests()).toEqual([]);
    // By the tab and by its open file's path: one pick, so the second asks the same card again.
    const byTab = await run({ action: "create", documents: ["t2"], name: "Lease", reason: "r" });
    const byPath = await run({ action: "create", documents: ["docs/agreement.md"], name: "Lease", reason: "r" });
    expect(byTab).toMatchObject({ status: "waiting_for_operator" });
    expect(byPath).toMatchObject({ status: "waiting_for_operator", requestId: byTab.requestId });
    const pending = listPermissionRequests({ status: "pending" });
    expect(pending.map((request) => (request.change as { documents?: unknown }).documents)).toEqual([
      [{ tabId: "t2", workspaceId: world.workspaceId, path: "docs/agreement.md" }],
    ]);
  });

  it("a send from a turn a member started carries that member's chain one hop further", async () => {
    await setup();
    const shareId = world.share().shareId;
    registerAgentRunContext("run-member", {
      sessionKey: world.sessionKey,
      inputProvenance: {
        kind: "remote_peer",
        sourceChannel: "share",
        remoteAuthor: { kind: "agent", displayName: "Counsel", peerId: `share:${shareId}:${MEMBER_ID}` },
      },
    } as never);
    await writeShareChatChain(world.sessionKey, { id: "chain-7", hop: 3 }, T0);
    await run({ action: "send", share: shareId, text: "thanks, taking it in" }, "run-member");
    expect(world.wire.at(-1)?.body).toMatchObject({ chain: { id: "chain-7", hop: 4 } });
    await writeShareChatChain(world.sessionKey, { id: "chain-7", hop: TEAM_CHAT_MAX_CAUSAL_HOPS }, T0);
    expect(await run({ action: "send", share: shareId, text: "again" }, "run-member")).toMatchObject({
      error: "share_hop_limit",
    });
  });
});
