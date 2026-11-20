// Regenerates ui/src/test/fixtures/sessions-compaction-get.answers.json: the answers the runtime's own
// `readSessionCompactionSettings` gives (the body of `sessions.compaction.get`, wrapped as the method wraps it) for
// a few sessions of one configuration. The UI's adapter test reads that file, so the adapter is checked against what
// the runtime sends and not only against what the UI expects it to send. Run it on a runner:
//
//   cd runtime && node --import tsx ../ui/scripts/capture-compaction-answers.mts ../ui/src/test/fixtures/sessions-compaction-get.answers.json
//
// (the runtime's `node_modules` carries tsx; the answers hold `Date`-free figures, so a new capture differs only when
// the runtime's answer does). The script writes the file itself and never to stdout: importing the runtime prints a
// subsystem log line (`[agents/auth-profiles] ...`) on stdout, which a shell redirect put at the top of the JSON.
import { writeFileSync } from "node:fs";
import { readSessionCompactionSettings } from "../../runtime/src/gateway/session-compaction-read.ts";

const outPath = process.argv[2];
if (!outPath) {
  console.error("usage: capture-compaction-answers.mts <output file>");
  process.exit(2);
}

const SESSION_KEY = "agent:main:chat:one";

const cfg = {
  models: {
    providers: {
      "test-provider": {
        baseUrl: "https://models.invalid/v1",
        api: "openai-completions",
        models: [
          {
            id: "small-model",
            name: "Small",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 100_000,
            maxTokens: 8_192,
          },
        ],
      },
    },
  },
  agents: { defaults: { compaction: { mode: "safeguard" } } },
};

const row = {
  sessionId: "session-1",
  updatedAt: 1,
  modelProvider: "test-provider",
  model: "small-model",
  measuredBasePrompt: { tokens: 30_000, provider: "test-provider", model: "small-model" },
};

const lastTurn = {
  sessionId: "session-1",
  turn: { sessionId: "session-1", sessionFile: "/sessions/session-1.jsonl", workspaceDir: "/workspace" },
  request: {
    startedAt: 1_700_000_000_000,
    provider: "anthropic",
    model: "claude-test",
    api: "anthropic-messages",
    promptTokens: 60_000,
  },
};

function answer(entry: Record<string, unknown>) {
  return {
    ok: true,
    key: SESSION_KEY,
    sessionId: "session-1",
    ...readSessionCompactionSettings({ cfg: cfg as never, sessionKey: SESSION_KEY, entry: entry as never, agentId: "main" }),
  };
}

const answers = {
  // Nothing of the chat's own, no request yet.
  plain: answer(row),
  // A trigger so low a compaction could free nothing: raised to its floor.
  raised: answer({ ...row, compaction: { trigger: { percent: 1 }, summary: { percent: 30 } } }),
  // Compacts only when full, and idle set on by the chat itself.
  full: answer({ ...row, compaction: { trigger: "full", idle: { enabled: true, percent: 60 } } }),
  // A last request on a route with a five-minute cache: idle cannot apply.
  idleTooShort: answer({ ...row, lastTurn, compaction: { idle: { enabled: true } } }),
  // Idle turned off by the chat.
  idleOff: answer({ ...row, compaction: { idle: { enabled: false } } }),
};

writeFileSync(outPath, `${JSON.stringify(answers, null, 2)}\n`);
