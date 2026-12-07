import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  getApiKeyForModelMock,
  loadCompactHooksHarness,
  resetCompactHooksHarnessMocks,
  resolveModelMock,
  sessionCompactImpl,
  sessionMessages,
} from "./compact.hooks.harness.js";

/**
 * A compaction that is part of a run picks its account for that run's turn (Use in Arc step 7, T-1206): the key call
 * gets the context the run holds (`readHeldRunTurnUseContext`), so an account switched off for unattended work or for
 * other people's use never compacts such a turn. A compaction no run holds (a manual one) chooses as before.
 */

let compactEmbeddedPiSessionDirect: Awaited<
  ReturnType<typeof loadCompactHooksHarness>
>["compactEmbeddedPiSessionDirect"];
let holdRunTurnOrigin: typeof import("../turn-origin.js").holdRunTurnOrigin;

beforeAll(async () => {
  const loaded = await loadCompactHooksHarness();
  compactEmbeddedPiSessionDirect = loaded.compactEmbeddedPiSessionDirect;
  ({ holdRunTurnOrigin } = await import("../turn-origin.js"));
});

beforeEach(() => {
  resetCompactHooksHarnessMocks();
  sessionCompactImpl.mockResolvedValue({
    summary: "summary",
    firstKeptEntryId: "entry-1",
    tokensBefore: 120,
    details: { ok: true },
  });
  sessionMessages.splice(
    0,
    sessionMessages.length,
    { role: "user", content: "hello", timestamp: 1 },
    { role: "assistant", content: [{ type: "text", text: "hi" }], timestamp: 2 },
  );
  resolveModelMock.mockReturnValue({
    model: {
      provider: "openai",
      api: "openai-completions",
      id: "fake",
      input: ["text"],
      contextWindow: 128_000,
      maxTokens: 8_000,
    },
    error: null,
    authStorage: { setRuntimeApiKey: () => undefined },
    modelRegistry: {},
  } as never);
  getApiKeyForModelMock.mockResolvedValue({
    apiKey: "fixture-key", // secret-scan-ok: test fixture
    mode: "api-key",
    profileId: "openai:default",
    source: "profile:openai:default",
  });
});

async function compact(runId: string) {
  await compactEmbeddedPiSessionDirect({
    sessionId: "session-1",
    sessionKey: "agent:main:session-1",
    sessionFile: "/tmp/session.jsonl",
    workspaceDir: "/tmp",
    agentDir: "/tmp/agent",
    provider: "openai",
    model: "fake",
    runId,
  } as never);
  return getApiKeyForModelMock.mock.calls.at(-1)?.[0] as { turnContext?: unknown } | undefined;
}

describe("a compaction picks its account for the turn of the run it is part of", () => {
  it("hands the key call the context the run holds", async () => {
    const release = holdRunTurnOrigin("run-outside", { origin: "direct", passedOn: false }, "agent:main:session-1", {
      unattended: false,
      outside: true,
    });
    try {
      expect((await compact("run-outside"))?.turnContext).toEqual({ unattended: false, outside: true });
    } finally {
      release();
    }
  });

  it("hands it none for a run nobody holds", async () => {
    expect((await compact("run-nobody-holds"))?.turnContext).toBeUndefined();
  });
});
