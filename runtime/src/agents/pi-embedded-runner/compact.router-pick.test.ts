/** The key a compaction asks for: on purpose for the operator's own router pick, as the turn asks, else not. */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  getApiKeyForModelMock,
  loadCompactHooksHarness,
  resetCompactHooksHarnessMocks,
} from "./compact.hooks.harness.js";

describe("the key of a compaction on a router model", () => {
  let compact: Awaited<ReturnType<typeof loadCompactHooksHarness>>["compactEmbeddedPiSessionDirect"];

  beforeAll(async () => {
    ({ compactEmbeddedPiSessionDirect: compact } = await loadCompactHooksHarness());
  });

  beforeEach(() => {
    resetCompactHooksHarnessMocks();
    getApiKeyForModelMock.mockClear();
  });

  async function useAsked(operatorPickedModel?: boolean): Promise<unknown> {
    await compact({
      sessionId: "session-1",
      sessionKey: "agent:main:session-1",
      sessionFile: "/tmp/session.jsonl",
      workspaceDir: "/tmp",
      provider: "cliproxy",
      model: "router-only-model",
      authProfileId: "cliproxy:default",
      ...(operatorPickedModel ? { operatorPickedModel } : {}),
    });
    return (getApiKeyForModelMock.mock.calls as unknown as Array<[{ use?: unknown }]>)[0]?.[0].use;
  }

  it("is asked on purpose when the operator picked the model", async () => {
    expect(await useAsked(true)).toBe("on-purpose");
  });

  it("is asked as before otherwise", async () => {
    expect(await useAsked()).toBeUndefined();
  });
});
