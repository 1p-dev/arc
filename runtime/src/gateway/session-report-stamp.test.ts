import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../config/sessions/types.js";

const LEAD = "agent:arc-manager:subagent:lead-1";
const OTHER_LEAD = "agent:arc-manager:subagent:lead-2";
const AUTHOR = "agent:arc-coder:acp:author-1";
const REVIEWER = "agent:agy-pc:subagent:reviewer-1";
const SIBLING = "agent:arc-coder:acp:sibling-1";

const state = vi.hoisted(() => ({
  rows: new Map<string, SessionEntry>(),
  writes: [] as Array<{ sessionKey: string; patch: Partial<SessionEntry> | null }>,
}));

vi.mock("./session-utils.js", () => ({
  loadSessionEntry: (sessionKey: string) => ({
    storePath: "/tmp/store.json",
    canonicalKey: sessionKey,
    entry: state.rows.get(sessionKey),
  }),
}));

vi.mock("../config/sessions.js", () => ({
  updateSessionStoreEntry: async (params: {
    sessionKey: string;
    update: (entry: SessionEntry) => Promise<Partial<SessionEntry> | null>;
  }) => {
    const current = state.rows.get(params.sessionKey);
    if (!current) {
      return null;
    }
    const patch = await params.update(current);
    state.writes.push({ sessionKey: params.sessionKey, patch });
    if (patch) {
      state.rows.set(params.sessionKey, { ...current, ...patch });
    }
    return state.rows.get(params.sessionKey);
  },
}));

import { stampReportToLead } from "./session-report-stamp.js";

describe("stampReportToLead (with pairedWith, T-7425d2168ca9)", () => {
  beforeEach(() => {
    state.rows.clear();
    state.writes.length = 0;
  });

  it("stamps lastReportedAt when messaging own lead or paired partner under same lead", async () => {
    state.rows.set(REVIEWER, {
      sessionId: "s-rev",
      updatedAt: 1,
      spawnedBy: LEAD,
      pairedWith: { sessionKey: AUTHOR, pairedBy: LEAD },
    });

    await stampReportToLead({ senderKey: REVIEWER, recipientKey: AUTHOR, now: 1000 });
    expect(state.rows.get(REVIEWER)?.lastReportedAt).toBe(1000);

    await stampReportToLead({ senderKey: REVIEWER, recipientKey: LEAD, now: 2000 });
    expect(state.rows.get(REVIEWER)?.lastReportedAt).toBe(2000);
  });

  it("does not stamp for unrelated siblings or after moving under another lead", async () => {
    state.rows.set(REVIEWER, {
      sessionId: "s-rev",
      updatedAt: 1,
      spawnedBy: LEAD,
      pairedWith: { sessionKey: AUTHOR, pairedBy: LEAD },
    });

    await stampReportToLead({ senderKey: REVIEWER, recipientKey: SIBLING, now: 1000 });
    expect(state.writes).toEqual([]);

    state.rows.set(REVIEWER, {
      sessionId: "s-rev",
      updatedAt: 1,
      spawnedBy: LEAD,
      reportsTo: OTHER_LEAD,
      pairedWith: { sessionKey: AUTHOR, pairedBy: LEAD },
    });

    await stampReportToLead({ senderKey: REVIEWER, recipientKey: AUTHOR, now: 3000 });
    expect(state.writes).toEqual([]);
  });
});
