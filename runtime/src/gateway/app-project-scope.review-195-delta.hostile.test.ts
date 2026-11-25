import { describe, expect, it, vi } from "vitest";
import { getAppCredentialStore } from "../apps/app-credential.js";
import { APP_CREDENTIAL_SCOPES } from "../apps/permissions/index.js";
import { handleGatewayRequest } from "./server-methods.js";
import type { GatewayClient } from "./server-methods/types.js";

/**
 * Delta review of #195 at 06d1356b45: a team tree that spans projects (a chat moved to A with
 * `session_index.setProjects` while its root stays in B) is read whole from A's key. Fails at that head.
 */

const fixture = vi.hoisted(() => {
  const PROJECT_A = "aaaaaaaa-0000-4000-8000-00000000000a";
  const PROJECT_B = "bbbbbbbb-0000-4000-8000-00000000000b";
  const A_KEY = "agent:main:subagent:aaaa";
  const B_ROOT = "agent:main:dashboard:bbbb";
  const filed: Record<string, string> = { [A_KEY]: PROJECT_A, [B_ROOT]: PROJECT_B };
  return { PROJECT_A, A_KEY, B_ROOT, filed };
});

vi.mock("./app-project-lookup.js", () => ({
  appProjectLookup: {
    projectOfSession: (key: string) => fixture.filed[key] ?? "00000000-0000-0000-0000-000000000000",
    canonicalSessionKey: (key: string) => key.trim().toLowerCase(),
    jobInProject: () => false,
  },
}));

vi.mock("../chat-catalog/session-team.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readSessionTeamTree: () => ({
    rootKey: fixture.B_ROOT,
    rows: [
      { key: fixture.B_ROOT, parentKey: null, depth: 0, agentId: "main", title: "B's payroll" },
      { key: fixture.A_KEY, parentKey: fixture.B_ROOT, depth: 1, agentId: "main", title: "A's helper" },
    ],
    truncated: false,
  }),
}));

function appClient(): GatewayClient {
  const record = getAppCredentialStore().mint({
    ref: { source: "arc", name: "arc-live" },
    title: "Arc live",
    scopeProjectId: fixture.PROJECT_A,
  });
  return {
    connect: {
      minProtocol: 1,
      maxProtocol: 1,
      role: "operator",
      scopes: [...APP_CREDENTIAL_SCOPES],
      client: { id: "player-one-app", mode: "app", displayName: "Arc live", version: "1", platform: "web" },
    },
    connId: "app-conn",
    internal: {
      app: {
        source: "arc",
        name: "arc-live",
        scopeProjectId: record.scopeProjectId,
        credential: record.credential, // secret-scan-ok -- the wire field, not a value
      },
    },
  };
}

describe("#195 delta: a tree read from A's chat", () => {
  it("never carries B's rows", async () => {
    const respond = vi.fn();
    await handleGatewayRequest({
      req: { type: "req", id: "1", method: "session_team.tree", params: { sessionKey: fixture.A_KEY } },
      respond,
      client: appClient(),
      isWebchatConnect: () => false,
      context: { logGateway: { warn: vi.fn() } } as never,
    });
    const [ok, payload] = respond.mock.calls[0] ?? [];
    expect(ok).toBe(true);
    const keys = JSON.stringify(payload);
    expect(keys).not.toContain(fixture.B_ROOT);
  });
});
