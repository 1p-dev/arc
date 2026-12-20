import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { resolveApiKeyForProvider } from "../agents/model-auth.js";
import {
  makeInMemorySessionManager,
  type SessionEntry,
} from "../agents/pi-embedded-runner.sanitize-session-history.test-harness.js";
import { sanitizeSessionHistory } from "../agents/pi-embedded-runner/google.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "../agents/providers/virtual-account-adapter.js";
import { readHistoryPage } from "./chat-history-index.js";
import { readSessionMessages } from "./session-utils.fs.js";

const tmpDirs: string[] = [];

afterEach(() => {
  clearVirtualAccountAdaptersForTests();
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("switch notice accountKind for router subscription accounts", () => {
  it("resolves canonical accountKind='subscription' on a router virtual subscription profile alongside api-key transport mode", async () => {
    registerVirtualAccountAdapter({
      id: "cliproxy",
      listAccounts: async () => [],
      nameAccounts: async () => ({ ok: true, results: [] }),
      prepareRequest: () => null,
      fetchAccountUsage: async () => ({ provider: "anthropic", displayName: "Claude", windows: [] }),
      classifyError: () => ({
        kind: "upstream_error",
        retryable: false,
        reason: "err",
        trace: { connectionProfileId: "cliproxy:default" },
      }),
      connectionHealth: () => ({ healthy: true }),
    });
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:via:cliproxy:a5": {
          type: "api_key",
          provider: "anthropic",
          key: "router-client-key",
          accountKind: "subscription",
          servedModels: ["claude-fable-5-2"],
          servedKinds: ["chat"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a5/",
            ref: "auth-a5",
            label: "CLIProxyAPI",
          },
        },
        "cliproxy:default": {
          type: "api_key",
          provider: "cliproxy",
          key: "router-client-key",
        },
      },
    };

    const resolved = await resolveApiKeyForProvider({
      provider: "anthropic",
      modelId: "claude-fable-5-2",
      profileId: "anthropic:via:cliproxy:a5",
      store,
    });

    expect(resolved.mode).toBe("api-key");
    expect(resolved.accountKind).toBe("subscription");
  });

  it("writes accountKind into model-snapshot and surfaces it through both transcript readers", async () => {
    const sessionEntries: SessionEntry[] = [
      {
        type: "custom",
        customType: "model-snapshot",
        data: {
          timestamp: 1,
          provider: "anthropic",
          modelApi: "anthropic-messages",
          modelId: "claude-opus-5-5",
          credentialType: "api-key",
          accountKind: "subscription",
        },
      },
    ];
    const sessionManager = makeInMemorySessionManager(sessionEntries);

    await sanitizeSessionHistory({
      messages: [{ role: "user", content: [{ type: "text", text: "resume" }], timestamp: 1 }],
      modelApi: "anthropic-messages",
      provider: "anthropic",
      modelId: "claude-fable-5-2",
      credentialType: "api-key",
      accountKind: "subscription",
      sessionManager,
      sessionId: "sess-router-sub",
    });

    const snapshot = sessionEntries.at(-1);
    expect(snapshot).toMatchObject({
      type: "custom",
      customType: "model-snapshot",
      data: {
        provider: "anthropic",
        modelId: "claude-fable-5-2",
        credentialType: "api-key",
        accountKind: "subscription",
      },
    });
    expect(snapshot?.data).not.toHaveProperty("profileId");

    // Verify both core and indexed transcript readers surface __playerOne.accountKind on the divider.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "switch-account-kind-"));
    tmpDirs.push(tmpDir);
    const storePath = path.join(tmpDir, "sessions.json");
    const transcriptPath = path.join(tmpDir, "sess-router-sub.jsonl");
    const lines = [
      { type: "session", version: 3, id: "sess-router-sub" },
      {
        type: "custom",
        customType: "model-snapshot",
        id: "m1",
        timestamp: "2026-12-19T10:00:00.000Z",
        data: {
          timestamp: 1,
          provider: "anthropic",
          modelId: "claude-opus-5-5",
          credentialType: "api-key",
          accountKind: "subscription",
        },
      },
      {
        type: "custom",
        customType: "thinking-snapshot",
        id: "t1",
        timestamp: "2026-12-19T10:00:00.000Z",
        data: { timestamp: 1, thinkingLevel: "high" },
      },
      {
        type: "message",
        id: "u1",
        timestamp: "2026-12-19T10:01:00.000Z",
        message: { role: "user", content: [{ type: "text", text: "hello" }] },
      },
      {
        type: "custom",
        customType: "model-snapshot",
        id: "m2",
        timestamp: "2026-12-19T12:28:00.000Z",
        data: {
          timestamp: 2,
          provider: "anthropic",
          modelId: "claude-fable-5-2",
          credentialType: "api-key",
          accountKind: "subscription",
        },
      },
    ];
    fs.writeFileSync(transcriptPath, lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf-8");

    const coreMessages = readSessionMessages("sess-router-sub", storePath) as Array<{
      __playerOne?: Record<string, unknown>;
    }>;
    const coreDivider = coreMessages.find((m) => m.__playerOne?.kind === "model_change");
    expect(coreDivider?.__playerOne).toMatchObject({
      kind: "model_change",
      provider: "anthropic",
      modelId: "claude-fable-5-2",
      credentialType: "api-key",
      accountKind: "subscription",
      thinkingLevel: "high",
    });

    const indexedPage = readHistoryPage("sess-router-sub", transcriptPath, { limit: 100 });
    const indexedDivider = (indexedPage.messages as Array<{ __playerOne?: Record<string, unknown> }>).find(
      (m) => m.__playerOne?.kind === "model_change",
    );
    expect(indexedDivider?.__playerOne).toMatchObject({
      kind: "model_change",
      provider: "anthropic",
      modelId: "claude-fable-5-2",
      credentialType: "api-key",
      accountKind: "subscription",
      thinkingLevel: "high",
    });
  });
});
