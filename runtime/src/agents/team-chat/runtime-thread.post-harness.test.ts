/**
 * Only an embedded run drains the post queue (`post-delivery.ts`), so a `teammate` post to a coding harness answered
 * "posted" and never reached it. It is refused at the post, and nothing is queued.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { queueTeamChatPost } from "./runtime-thread.js";
import type { AgentChatToolContext } from "./target.js";
import {
  closeTeamChatThreadStore,
  listPendingTeamChatPosts,
  openTeamChatThread,
  setTeamChatDbPathForTests,
} from "./thread-store.js";

const MANAGER = "agent:main:main";
const HARNESS = "agent:wren:acp:3f0e9a52-5b7c-4d0e-9a51-1c2d3e4f5a6b";
let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-chat-post-harness-"));
  setTeamChatDbPathForTests(path.join(tempDir, "team-chat.db"));
});

afterEach(() => {
  closeTeamChatThreadStore();
  setTeamChatDbPathForTests(null);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("a post to a coding harness", () => {
  it("is refused, never answered posted, and nothing is queued for it", async () => {
    const { thread } = openTeamChatThread({
      kind: "explicit",
      requesterAgentId: "main",
      requesterSessionKey: MANAGER,
      targetAgentId: "wren",
      targetSessionKey: HARNESS,
      createdBy: MANAGER,
    });
    const posted = await queueTeamChatPost({
      oriented: {
        thread,
        senderAgentId: "main",
        senderSessionKey: MANAGER,
        recipientAgentId: "wren",
        recipientSessionKey: HARNESS,
        firstContact: false,
      },
      message: "Stop: this version is superseded.",
      context: { requesterSessionKey: MANAGER } as AgentChatToolContext,
      readArcTeam: () => undefined,
      senderOrigin: { origin: "operator", passedOn: false },
    });
    expect(posted.ok).toBe(false);
    expect(JSON.stringify(posted)).toContain("A coding harness does not take posts");
    expect(listPendingTeamChatPosts(HARNESS)).toEqual([]);
  });
});
