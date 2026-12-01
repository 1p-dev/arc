import { describe, expect, it } from "vitest";
import {
  MANAGER_RESPOND_BRIEF,
  pairedPartnerBrief,
  withHarnessFirstPromptBrief,
} from "../acp/control-plane/harness-mcp.js";
import { buildHarnessInputText } from "../acp/harness-input-text.js";
import { teamChatFromPairedPeer } from "../acp/harness-manager.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { isPairedPartnerOf, readSessionPair, resolvePairedPeer } from "./paired-session.js";
import {
  buildHarnessPairedPeerModelMarker,
  buildTeamChatInboundSystemContext,
  buildTeamChatModelText,
  normalizeTeamChatRecord,
  type TeamChatRecord,
} from "./team-chat.js";

const LEAD = "agent:arc-manager:subagent:lead-1";
const OTHER_LEAD = "agent:arc-manager:subagent:lead-2";
const AUTHOR = "agent:arc-coder:acp:author-1";
const REVIEWER = "agent:agy-pc:acp:reviewer-1";
const SIBLING = "agent:arc-coder:acp:other-worker";

function row(partial: Partial<SessionEntry>): SessionEntry {
  return { sessionId: "s-1", updatedAt: 1, ...partial };
}

function incomingRecord(fromSessionKey: string, toSessionKey: string, extra?: Partial<TeamChatRecord>): TeamChatRecord {
  return {
    threadId: "t-1",
    fromAgentId: "arc-coder",
    fromSessionKey,
    toAgentId: "agy-pc",
    toSessionKey,
    deliveryMode: "wake",
    direction: "incoming",
    ...extra,
  };
}

describe("paired-session (T-7425d2168ca9)", () => {
  it("reads well-formed pairedWith and ignores malformed entries", () => {
    expect(readSessionPair(row({ pairedWith: { sessionKey: ` ${AUTHOR} `, pairedBy: ` ${LEAD} ` } }))).toEqual({
      sessionKey: AUTHOR,
      pairedBy: LEAD,
    });
    expect(readSessionPair(row({ pairedWith: { sessionKey: "", pairedBy: LEAD } }))).toBeUndefined();
    expect(readSessionPair(undefined)).toBeUndefined();
  });

  it("resolves paired peer in both directions when both sit under pairedBy", () => {
    const authorRow = row({ spawnedBy: LEAD, label: "author-pr-1" });
    const reviewerRow = row({
      spawnedBy: LEAD,
      label: "review-pr-1",
      pairedWith: { sessionKey: AUTHOR, pairedBy: LEAD },
    });

    expect(
      resolvePairedPeer({
        senderKey: REVIEWER,
        senderEntry: reviewerRow,
        recipientKey: AUTHOR,
        recipientEntry: authorRow,
      }),
    ).toEqual({ pairedBy: LEAD });

    expect(
      resolvePairedPeer({
        senderKey: AUTHOR,
        senderEntry: authorRow,
        recipientKey: REVIEWER,
        recipientEntry: reviewerRow,
      }),
    ).toEqual({ pairedBy: LEAD });
  });

  it("drops paired trust automatically when either worker moves under another lead", () => {
    const movedAuthor = row({ spawnedBy: LEAD, reportsTo: OTHER_LEAD });
    const reviewerRow = row({ spawnedBy: LEAD, pairedWith: { sessionKey: AUTHOR, pairedBy: LEAD } });
    const movedReviewer = row({
      spawnedBy: LEAD,
      reportsTo: OTHER_LEAD,
      pairedWith: { sessionKey: AUTHOR, pairedBy: LEAD },
    });
    const authorRow = row({ spawnedBy: LEAD });

    expect(
      resolvePairedPeer({
        senderKey: REVIEWER,
        senderEntry: reviewerRow,
        recipientKey: AUTHOR,
        recipientEntry: movedAuthor,
      }),
    ).toBeUndefined();

    expect(
      resolvePairedPeer({
        senderKey: REVIEWER,
        senderEntry: movedReviewer,
        recipientKey: AUTHOR,
        recipientEntry: authorRow,
      }),
    ).toBeUndefined();

    expect(isPairedPartnerOf(movedReviewer, AUTHOR)).toBe(false);
    expect(isPairedPartnerOf(reviewerRow, AUTHOR)).toBe(true);
    expect(isPairedPartnerOf(reviewerRow, SIBLING)).toBe(false);
  });

  it("tags paired-peer messages in both directions and leaves unrelated siblings on the plain teammate tag", () => {
    const rows = new Map<string, SessionEntry>([
      [LEAD, row({ label: "arc-lead" })],
      [AUTHOR, row({ spawnedBy: LEAD, label: "author-pr-1" })],
      [REVIEWER, row({ spawnedBy: LEAD, label: "review-pr-1", pairedWith: { sessionKey: AUTHOR, pairedBy: LEAD } })],
      [SIBLING, row({ spawnedBy: LEAD, label: "other-coder" })],
    ]);
    const readEntry = (key: string) => rows.get(key);

    const peer = teamChatFromPairedPeer({
      recipientKey: AUTHOR,
      entry: rows.get(AUTHOR),
      record: incomingRecord(REVIEWER, AUTHOR),
      readEntry,
    });
    expect(peer).toEqual({ peerName: "review-pr-1", managerName: "arc-lead" });

    const rendered = buildTeamChatModelText("Found one P1.", incomingRecord(REVIEWER, AUTHOR), {
      fromPairedPeer: peer,
    });
    expect(rendered).toContain(buildHarnessPairedPeerModelMarker("review-pr-1", "arc-lead"));

    const siblingPeer = teamChatFromPairedPeer({
      recipientKey: AUTHOR,
      entry: rows.get(AUTHOR),
      record: incomingRecord(SIBLING, AUTHOR),
      readEntry,
    });
    expect(siblingPeer).toBeUndefined();

    const remotePeer = teamChatFromPairedPeer({
      recipientKey: AUTHOR,
      entry: rows.get(AUTHOR),
      record: incomingRecord(REVIEWER, AUTHOR, {
        remoteAuthor: { kind: "agent", peerId: "remote-1", displayName: "Remote" },
      }),
      readEntry,
    });
    expect(remotePeer).toBeUndefined();
  });

  it("routes paired embedded start guidance to replyTargetSessionKey while reserving outcomes for lead", () => {
    const rec = normalizeTeamChatRecord({
      ...incomingRecord(LEAD, REVIEWER),
      replyTargetSessionKey: AUTHOR,
      replyTargetLabel: "author-pr-1",
    });
    expect(rec?.replyTargetSessionKey).toBe(AUTHOR);
    expect(rec?.replyTargetLabel).toBe("author-pr-1");

    const guidance = buildTeamChatInboundSystemContext(rec);
    expect(guidance).toContain(`teammate(action="send", sessionKey=${JSON.stringify(AUTHOR)}`);
    expect(guidance).toContain(`teammate(action="send", sessionKey=${JSON.stringify(LEAD)}`);
  });

  it("replaces bare MANAGER_RESPOND_BRIEF with pairedPartnerBrief on a paired harness first prompt", () => {
    const partner = { sessionKey: AUTHOR, name: "author-pr-1", managerName: "arc-lead" };
    const prompt = withHarnessFirstPromptBrief("Review PR #750.", {
      managerName: "arc-lead",
      connected: true,
      pairedPartner: partner,
    });
    expect(prompt).toContain(pairedPartnerBrief(partner));
    expect(prompt).not.toContain(MANAGER_RESPOND_BRIEF);
    expect(prompt).toContain(AUTHOR);
  });

  it("falls back to plain teammate marker in buildHarnessInputText for unpaired siblings", () => {
    const text = buildHarnessInputText({
      body: "ping",
      sessionEntry: row({ spawnedBy: LEAD }),
      sessionAgentId: "arc-coder",
      sessionKey: AUTHOR,
      teamChat: { record: incomingRecord(SIBLING, AUTHOR) },
    });
    expect(text).toContain('[Team chat: message from agent "arc-coder", not the operator]');
  });
});
