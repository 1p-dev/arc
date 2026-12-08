import { describe, expect, it } from "vitest";
import { chatKindOf, type SessionChatKind } from "./session-key-utils.js";

const CASES: Array<{ key: string | null | undefined; expected: SessionChatKind; why: string }> = [
  // Cron runs and cron job chats
  { key: "agent:main:cron:nightly", expected: "cron", why: "cron job chat under an agent" },
  { key: "agent:main:cron:nightly:run:abc-123", expected: "cron", why: "cron run under an agent" },
  { key: "agent:ops:cron:hourly:run:run-42", expected: "cron", why: "cron run under another agent" },
  { key: "  AGENT:Main:CRON:Daily:RUN:R1  ", expected: "cron", why: "mixed case and surrounding spaces" },
  { key: "cron:nightly", expected: "cron", why: "bare cron key" },
  { key: "cron:nightly:run:abc", expected: "cron", why: "bare cron run key" },
  {
    key: "agent:main:cron:nightly:subagent:worker-1",
    expected: "cron",
    why: "cron takes precedence over nested subagent",
  },

  // Helpers: subagents (including nested) and other spawned chats
  { key: "agent:main:subagent:worker-1", expected: "helper", why: "top-level subagent" },
  {
    key: "agent:main:subagent:parent-1:subagent:child-2",
    expected: "helper",
    why: "subagent of a subagent",
  },
  {
    key: "agent:main:aa:chat-1:subagent:child-1",
    expected: "helper",
    why: "subagent nested under a chat key",
  },
  { key: "subagent:bare-worker", expected: "helper", why: "bare subagent key" },
  { key: "agent:claude:acp:task-1", expected: "helper", why: "ACP harness chat" },
  { key: "acp:bare-task", expected: "helper", why: "bare ACP key" },
  { key: "agent:main:flowdown:run-1", expected: "helper", why: "flowdown child run" },
  { key: "flowdown:bare-run", expected: "helper", why: "bare flowdown key" },

  // User chats: everything else
  { key: "agent:main:main", expected: "user", why: "agent main chat" },
  { key: "agent:main:aa:27d393f1-5f3d-4d5a-b80c-c65073951a72", expected: "user", why: "Arc web chat" },
  { key: "agent:main:chat:abc", expected: "user", why: "plain chat key" },
  { key: "agent:main:telegram:dm:123", expected: "user", why: "messaging channel chat" },
  { key: "agent:main:voice:call-1", expected: "user", why: "voice call chat" },
  { key: "agent:main:a2a:digest-1", expected: "user", why: "A2A conversation" },
  { key: "", expected: "user", why: "empty key" },
  { key: null, expected: "user", why: "null key" },
  { key: undefined, expected: "user", why: "undefined key" },
];

describe("chatKindOf", () => {
  for (const testCase of CASES) {
    it(`classifies ${String(testCase.key)} as ${testCase.expected} (${testCase.why})`, () => {
      expect(chatKindOf(testCase.key)).toBe(testCase.expected);
    });
  }
});
