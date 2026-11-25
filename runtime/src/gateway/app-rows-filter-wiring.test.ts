import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

const PROJECT_A = "aaaaaaaa-0000-4000-8000-00000000000a";
const PROJECT_B = "bbbbbbbb-0000-4000-8000-00000000000b";
const A_KEY = "agent:main:dashboard:a-chat";
const B_KEY = "agent:main:dashboard:b-lead";
const filed: Record<string, string> = { [A_KEY]: PROJECT_A, [B_KEY]: PROJECT_B };

vi.mock("./app-project-lookup.js", () => ({
  appProjectLookup: {
    projectOfSession: (key: string) => filed[key] ?? "default",
    canonicalSessionKey: (key: string) => key.trim().toLowerCase(),
    jobInProject: () => false,
    isProject: (value: string) => value === PROJECT_A || value === PROJECT_B,
  },
}));

const { getAppCredentialStore } = await import("../apps/app-credential.js");
const { handleGatewayRequest } = await import("./server-methods.js");

function appClient() {
  const record = getAppCredentialStore().mint({
    ref: { source: "arc", name: "arc-live" },
    title: "Live arc",
    scopeProjectId: PROJECT_A,
  });
  return {
    connect: {
      minProtocol: 1,
      maxProtocol: 1,
      role: "operator",
      scopes: ["operator.read", "operator.write"],
      client: { id: "player-one-app", mode: "app", displayName: "Live arc", version: "1", platform: "web" },
    },
    connId: "app-conn",
    internal: {
      app: { source: "arc" as const, name: "arc-live", scopeProjectId: PROJECT_A, credential: record.credential }, // secret-scan-ok -- a test mark, not a value
    },
  };
}

/**
 * The review of #206 (25 Nov 2026, P3 3): the `keys` row filter is not only declared, it is applied at the gate, so an
 * app's catalogue read comes back without another project's keys.
 */
describe("the keys row filter, through the gate", () => {
  it("takes another project's key out of session_index.get's row before the app gets it", async () => {
    const respond = vi.fn();
    const handler = vi.fn(({ respond: answer }: { respond: (ok: boolean, payload?: unknown) => void }) => {
      answer(true, { row: { key: A_KEY, leadKey: B_KEY, rootKey: B_KEY, title: "a" } });
    });
    await handleGatewayRequest({
      req: { type: "req", id: "1", method: "session_index.get", params: { sessionKey: A_KEY } },
      respond,
      client: appClient() as never,
      isWebchatConnect: () => false,
      context: { logGateway: { warn: vi.fn() }, chatAbortControllers: new Map() } as never,
      extraHandlers: { "session_index.get": handler as never },
    });
    expect(handler).toHaveBeenCalled();
    expect(respond.mock.calls[0]?.[1]).toEqual({ row: { key: A_KEY, leadKey: null, rootKey: null, title: "a" } });
  });
});

describe("chat.abort's subagent cascade, as chat.ts wires it", () => {
  it("passes every cascade the app's reach (`mayReach: appCascadeFilter(...)`), and the stop takes it", () => {
    const chat = readFileSync(path.resolve(__dirname, "server-methods/chat.ts"), "utf8");
    const cascades =
      chat.match(/cascadeSubagents: true,\n\s*mayReach: appCascadeFilter\(client, appProjectLookup\),/g) ?? [];
    expect(cascades.length).toBe((chat.match(/cascadeSubagents: true,/g) ?? []).length);
    expect(cascades.length).toBeGreaterThan(0);
    expect(chat).toMatch(/\.\.\.\(params\.mayReach \? \{ mayReach: params\.mayReach \} : \{\}\)/);
  });
});
