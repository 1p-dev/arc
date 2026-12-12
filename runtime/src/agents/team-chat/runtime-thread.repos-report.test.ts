/**
 * Tests for the `Repos searched:` report line, cap-safe footer appending,
 * actionable >30 KiB refusal, and `queueTeamChatPost` retry idempotency in
 * `agents/team-chat/runtime-thread.ts` (T-1212-repo-search-report-line +
 * T-1212-manager-respond-4000-char-cap-loops-harness).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import { INLINE_USER_TURN_LIMIT_BYTES } from "../../gateway/inline-user-turn-limit.js";
import { queueTeamChatPost, startTeamChatExchange, type TeamChatRuntimeDeps } from "./runtime-thread.js";
import type { AgentChatToolContext } from "./target.js";
import {
  closeTeamChatThreadStore,
  getTeamChatPost,
  openTeamChatThread,
  setTeamChatDbPathForTests,
} from "./thread-store.js";

const LEAD = "agent:lead:aa:lead-1";
const CODER = "agent:coder:subagent:a2a-coder-1";
const WORKER = "agent:ops:subagent:a2a-ops-1";
const PEER = "agent:reviewer:subagent:a2a-peer-1";

let tempDir = "";
const entries = new Map<string, SessionEntry>();

function makeContext(requesterSessionKey: string): AgentChatToolContext {
  return {
    requesterSessionKey,
    cfg: {},
    loadSessionEntry: (sessionKey: string) => ({
      cfg: {},
      storePath: "",
      store: {},
      canonicalKey: sessionKey,
      entry: entries.get(sessionKey),
    }),
  } as unknown as AgentChatToolContext;
}

type DeliveredCall = { input?: { text?: string } };

function makeDeliverSpy(deliveryId: string) {
  return vi.fn(async (_req: DeliveredCall) => ({ status: "accepted" as const, deliveryId }));
}

function makeDeps(deliverSpy: ReturnType<typeof makeDeliverSpy>): TeamChatRuntimeDeps {
  return {
    deliverSessionInput: deliverSpy,
    arcTeams: { read: () => undefined },
    labelTakeover: {
      carryInputs: vi.fn(async () => ({ carried: 0, skipped: 0 })),
    },
  } as unknown as TeamChatRuntimeDeps;
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-chat-repos-report-"));
  setTeamChatDbPathForTests(path.join(tempDir, "team-chat.db"));
  entries.clear();
  entries.set(LEAD, { sessionId: "lead-s", updatedAt: 1 } as SessionEntry);
  entries.set(CODER, {
    sessionId: "coder-s",
    updatedAt: 1,
    spawnedBy: LEAD,
    loadedSkills: ["coding-best-practices"],
  } as SessionEntry);
  entries.set(WORKER, {
    sessionId: "worker-s",
    updatedAt: 1,
    spawnedBy: LEAD,
    loadedSkills: ["arc-worker"],
  } as SessionEntry);
  entries.set(PEER, {
    sessionId: "peer-s",
    updatedAt: 1,
    spawnedBy: LEAD,
  } as SessionEntry);
});

afterEach(() => {
  closeTeamChatThreadStore();
  setTeamChatDbPathForTests(null);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("runtime-thread Repos searched report line", () => {
  it("appends Repos searched on a coder's report to its lead (none or searched list), and skips non-coders and peers", async () => {
    const deliver = makeDeliverSpy("d-1");
    const deps = makeDeps(deliver);

    // 1. Coder with no searched repos -> `Repos searched: none`
    const coderThread = openTeamChatThread({
      kind: "explicit",
      requesterAgentId: "lead",
      requesterSessionKey: LEAD,
      targetAgentId: "coder",
      targetSessionKey: CODER,
      createdBy: LEAD,
    }).thread;
    const r1 = await startTeamChatExchange({
      oriented: {
        thread: coderThread,
        senderAgentId: "coder",
        senderSessionKey: CODER,
        recipientAgentId: "lead",
        recipientSessionKey: LEAD,
        firstContact: false,
      },
      message: "Draft ready.",
      context: makeContext(CODER),
      options: {},
      deps,
      chain: { id: "c1", hop: 1 },
      senderOrigin: { origin: "operator", passedOn: true },
    });
    expect(r1.ok).toBe(true);
    expect(deliver.mock.calls[0]?.[0]?.input?.text).toBe("Draft ready.\n\nRepos searched: none");

    // 2. Coder after searching a repo -> `Repos searched: 1p-dev/arc`
    entries.set(CODER, { ...entries.get(CODER)!, searchedRepos: ["1p-dev/arc"] });
    const r2 = await startTeamChatExchange({
      oriented: {
        thread: coderThread,
        senderAgentId: "coder",
        senderSessionKey: CODER,
        recipientAgentId: "lead",
        recipientSessionKey: LEAD,
        firstContact: false,
      },
      message: "PR green.",
      context: makeContext(CODER),
      options: {},
      deps,
      chain: { id: "c1", hop: 2 },
      senderOrigin: { origin: "operator", passedOn: true },
    });
    expect(r2.ok).toBe(true);
    expect(deliver.mock.calls[1]?.[0]?.input?.text).toBe("PR green.\n\nRepos searched: 1p-dev/arc");

    // 3. Non-coding worker with no searched repos -> NO line
    const workerThread = openTeamChatThread({
      kind: "explicit",
      requesterAgentId: "lead",
      requesterSessionKey: LEAD,
      targetAgentId: "ops",
      targetSessionKey: WORKER,
      createdBy: LEAD,
    }).thread;
    const r3 = await startTeamChatExchange({
      oriented: {
        thread: workerThread,
        senderAgentId: "ops",
        senderSessionKey: WORKER,
        recipientAgentId: "lead",
        recipientSessionKey: LEAD,
        firstContact: false,
      },
      message: "Deploy healthy.",
      context: makeContext(WORKER),
      options: {},
      deps,
      chain: { id: "c2", hop: 1 },
      senderOrigin: { origin: "operator", passedOn: true },
    });
    expect(r3.ok).toBe(true);
    expect(deliver.mock.calls[2]?.[0]?.input?.text).toBe("Deploy healthy.");

    // 4. Non-coding worker that DID search a repo -> gets the line
    entries.set(WORKER, { ...entries.get(WORKER)!, searchedRepos: ["1p-dev/arc-platform"] });
    const r4 = await startTeamChatExchange({
      oriented: {
        thread: workerThread,
        senderAgentId: "ops",
        senderSessionKey: WORKER,
        recipientAgentId: "lead",
        recipientSessionKey: LEAD,
        firstContact: false,
      },
      message: "Checked config.",
      context: makeContext(WORKER),
      options: {},
      deps,
      chain: { id: "c2", hop: 2 },
      senderOrigin: { origin: "operator", passedOn: true },
    });
    expect(r4.ok).toBe(true);
    expect(deliver.mock.calls[3]?.[0]?.input?.text).toBe("Checked config.\n\nRepos searched: 1p-dev/arc-platform");

    // 5. Coder messaging a non-lead peer -> NO line
    const peerThread = openTeamChatThread({
      kind: "explicit",
      requesterAgentId: "coder",
      requesterSessionKey: CODER,
      targetAgentId: "reviewer",
      targetSessionKey: PEER,
      createdBy: CODER,
    }).thread;
    const r5 = await startTeamChatExchange({
      oriented: {
        thread: peerThread,
        senderAgentId: "coder",
        senderSessionKey: CODER,
        recipientAgentId: "reviewer",
        recipientSessionKey: PEER,
        firstContact: false,
      },
      message: "Ready for review.",
      context: makeContext(CODER),
      options: {},
      deps,
      chain: { id: "c3", hop: 1 },
      senderOrigin: { origin: "operator", passedOn: true },
    });
    expect(r5.ok).toBe(true);
    expect(deliver.mock.calls[4]?.[0]?.input?.text).toBe("Ready for review.");
  });

  it("lands a 29 KiB report plus the line, keeps a near-30 KiB report within 30 KiB, and refuses 40 KiB actionably", async () => {
    const deliver = makeDeliverSpy("d-2");
    const deps = makeDeps(deliver);
    entries.set(CODER, { ...entries.get(CODER)!, searchedRepos: ["1p-dev/arc"] });
    const thread = openTeamChatThread({
      kind: "explicit",
      requesterAgentId: "lead",
      requesterSessionKey: LEAD,
      targetAgentId: "coder",
      targetSessionKey: CODER,
      createdBy: LEAD,
    }).thread;
    const oriented = {
      thread,
      senderAgentId: "coder",
      senderSessionKey: CODER,
      recipientAgentId: "lead",
      recipientSessionKey: LEAD,
      firstContact: false,
    };

    const report29k = "x".repeat(29 * 1024);
    const ok29 = await startTeamChatExchange({
      oriented,
      message: report29k,
      context: makeContext(CODER),
      options: {},
      deps,
      chain: { id: "c4", hop: 1 },
      senderOrigin: { origin: "operator", passedOn: true },
    });
    expect(ok29.ok).toBe(true);
    const delivered29 = String(deliver.mock.calls[0]?.[0]?.input?.text ?? "");
    expect(delivered29).toBe(`${report29k}\n\nRepos searched: 1p-dev/arc`);
    expect(Buffer.byteLength(delivered29, "utf8")).toBeLessThanOrEqual(INLINE_USER_TURN_LIMIT_BYTES);

    // Near 30 KiB: body fits, body+footer alone would exceed 30 KiB -> trimmed so footer never causes rejection
    const near30k = "y".repeat(INLINE_USER_TURN_LIMIT_BYTES - 5);
    const okEdge = await startTeamChatExchange({
      oriented,
      message: near30k,
      context: makeContext(CODER),
      options: {},
      deps,
      chain: { id: "c4", hop: 2 },
      senderOrigin: { origin: "operator", passedOn: true },
    });
    expect(okEdge.ok).toBe(true);
    const deliveredEdge = String(deliver.mock.calls[1]?.[0]?.input?.text ?? "");
    expect(Buffer.byteLength(deliveredEdge, "utf8")).toBeLessThanOrEqual(INLINE_USER_TURN_LIMIT_BYTES);
    expect(deliveredEdge.endsWith("\n\nRepos searched: 1p-dev/arc")).toBe(true);

    // 40 KiB -> actionable refusal, never composer instructions
    const refused40 = await startTeamChatExchange({
      oriented,
      message: "z".repeat(40 * 1024),
      context: makeContext(CODER),
      options: {},
      deps,
      chain: { id: "c4", hop: 3 },
      senderOrigin: { origin: "operator", passedOn: true },
    });
    expect(refused40.ok).toBe(false);
    const errText = JSON.stringify(refused40);
    expect(errText).toContain("40960 UTF-8 bytes");
    expect(errText).toContain("workspace file");
    expect(errText.toLowerCase()).not.toContain("composer");
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  it("appends the line in queueTeamChatPost and keeps postId retries idempotent even after another repo search", async () => {
    const thread = openTeamChatThread({
      kind: "explicit",
      requesterAgentId: "lead",
      requesterSessionKey: LEAD,
      targetAgentId: "coder",
      targetSessionKey: CODER,
      createdBy: LEAD,
    }).thread;
    const oriented = {
      thread,
      senderAgentId: "coder",
      senderSessionKey: CODER,
      recipientAgentId: "lead",
      recipientSessionKey: LEAD,
      firstContact: false,
    };

    const first = await queueTeamChatPost({
      oriented,
      message: "Done with step 2.",
      context: makeContext(CODER),
      postId: "post-idem-1",
      readArcTeam: () => undefined,
      senderOrigin: { origin: "operator", passedOn: true },
    });
    expect(first.ok).toBe(true);
    expect(getTeamChatPost("post-idem-1")?.descriptor.message).toBe("Done with step 2.\n\nRepos searched: none");

    // Coder searches a repo, then retries the exact same postId and message -> still idempotent!
    entries.set(CODER, { ...entries.get(CODER)!, searchedRepos: ["1p-dev/arc"] });
    const retrySame = await queueTeamChatPost({
      oriented,
      message: "Done with step 2.",
      context: makeContext(CODER),
      postId: "post-idem-1",
      readArcTeam: () => undefined,
      senderOrigin: { origin: "operator", passedOn: true },
    });
    expect(retrySame.ok).toBe(true);
    if (retrySame.ok) {
      expect(retrySame.postId).toBe("post-idem-1");
    }

    // Retrying the same postId with a different message must still be rejected
    const retryDifferent = await queueTeamChatPost({
      oriented,
      message: "Different report body.",
      context: makeContext(CODER),
      postId: "post-idem-1",
      readArcTeam: () => undefined,
      senderOrigin: { origin: "operator", passedOn: true },
    });
    expect(retryDifferent.ok).toBe(false);
    expect(JSON.stringify(retryDifferent)).toContain("different team-chat post");
  });
});
