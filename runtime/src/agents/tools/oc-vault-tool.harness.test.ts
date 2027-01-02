/**
 * `oc_vault` in a coding harness's hands (`oc-vault-tool.harness.ts`): the
 * harness is its own recipient, it searches and uses keys as files, and the
 * rest of the tool is closed to it. A use answers a path, never a value.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { VaultAuthorizationContext } from "../../vault/types.js";

const vault = vi.hoisted(() => ({ contexts: [] as VaultAuthorizationContext[], calls: [] as string[] }));

vi.mock("../../projects/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../projects/store.js")>()),
  getSessionProjectId: () => "project-a",
}));

vi.mock("../../vault/runtime.js", () => ({
  getVaultService: async () =>
    new Proxy(
      {},
      {
        // Not a thenable: the service is awaited.
        get: (_target, method: string) =>
          method === "then"
            ? undefined
            : (context: VaultAuthorizationContext) => {
                vault.calls.push(method);
                vault.contexts.push(context);
                if (method === "searchPage") {
                  return Promise.resolve({ items: [], total: 0, nextCursor: undefined });
                }
                return Promise.reject(new Error(`${method} is not for this test`));
              },
      },
    ),
}));

const { createOcVaultTool } = await import("./oc-vault-tool.js");
const { answerHarnessVaultAction } = await import("./oc-vault-tool.harness.js");
const { createVaultAgentContext, isVaultAgentSurfaceAllowed } = await import("../../vault/access.js");

const HARNESS = "agent:claude:acp:11111111-1111-4111-8111-111111111111";
const harnessContext = {
  agentId: "claude",
  sessionKey: HARNESS,
  config: {},
  harness: { recipientId: "claude", workdir: "/home/node/.1p/workspaces/claude" },
};

function textOf(result: unknown): string {
  return JSON.stringify((result as { content?: unknown }).content ?? result);
}

beforeEach(() => {
  vault.contexts = [];
  vault.calls = [];
});

describe("the Vault a harness holds", () => {
  it("is the harness's, as its own recipient in its session's project", () => {
    const context = createVaultAgentContext(harnessContext, { consumer: "oc_vault", purpose: "discover" });
    expect(context).toMatchObject({
      principalType: "harness",
      principalId: "claude",
      sessionKey: HARNESS,
      projectId: "project-a",
    });
  });

  it("is open only to a harness the operator allows, in a session", () => {
    expect(isVaultAgentSurfaceAllowed(harnessContext)).toBe(true);
    expect(isVaultAgentSurfaceAllowed({ ...harnessContext, sessionKey: undefined })).toBe(false);
    expect(isVaultAgentSurfaceAllowed({ ...harnessContext, config: { acp: { allowedAgents: ["codex"] } } })).toBe(
      false,
    );
    expect(createOcVaultTool({ ...harnessContext, config: { acp: { allowedAgents: ["codex"] } } })).toBeNull();
  });

  it("offers search and request only", () => {
    const tool = createOcVaultTool(harnessContext);
    // The narrowed schema is a literal type; the test reads it as plain JSON Schema.
    const parameters = tool?.parameters as unknown as { properties: Record<string, { enum?: string[] }> };
    expect(parameters.properties.action.enum).toEqual(["search", "request"]);
    for (const field of ["principalType", "principalId", "access", "reveal", "name", "grantId", "requestId"]) {
      expect(parameters.properties).not.toHaveProperty(field);
    }
  });

  it.each([
    "generate",
    "share",
    "access_request",
    "grant_revoke",
    "read",
    "release",
    "access_request_status",
    "access_request_cancel",
    "delete",
  ])("refuses %s, and asks the Vault nothing", async (action) => {
    const tool = createOcVaultTool(harnessContext);
    const result = await tool?.execute("call-1", {
      action,
      ref: { source: "vault", provider: "player-one", id: "item-1" },
    });
    expect(textOf(result)).toContain("not_for_a_harness");
    expect(vault.calls).toEqual([]);
  });

  it("searches as the harness", async () => {
    const tool = createOcVaultTool(harnessContext);
    await tool?.execute("call-1", { action: "search", query: "deploy" });
    expect(vault.calls).toEqual(["searchPage"]);
    expect(vault.contexts[0]).toMatchObject({ principalType: "harness", principalId: "claude" });
  });

  it("uses a key as a file: the answer is the path and never the value", async () => {
    const provide = vi.fn(async () => ({
      ok: true as const,
      key: { itemId: "item-1", env: "P1_KEY_FILE_DEPLOY_TOKEN", label: "Deploy token" },
      path: "/tmp/.player-one-vault-materials-1-1/P1_KEY_FILE_DEPLOY_TOKEN",
    }));
    const result = await answerHarnessVaultAction(
      { action: "request", ref: { source: "vault", provider: "player-one", id: "item-1" }, purpose: "deploy" },
      harnessContext,
      { provide },
    );
    expect(provide).toHaveBeenCalledWith({
      sessionKey: HARNESS,
      harness: "claude",
      workdir: harnessContext.harness.workdir,
      itemId: "item-1",
    });
    const answer = JSON.parse((result as { content: Array<{ text: string }> }).content[0].text);
    expect(answer).toMatchObject({
      ok: true,
      status: "file_ready",
      file: {
        path: "/tmp/.player-one-vault-materials-1-1/P1_KEY_FILE_DEPLOY_TOKEN",
        variable: "P1_KEY_FILE_DEPLOY_TOKEN",
      },
    });
    expect(Object.keys(answer)).not.toContain("value");
  });

  it("refuses a request with no ref, and one the Vault does not grant, in their own words", async () => {
    const provide = vi.fn(async () => ({
      ok: false as const,
      reason: "not_granted" as const,
      message: "Not granted.",
    }));
    const noRef = await answerHarnessVaultAction({ action: "request" }, harnessContext, { provide });
    expect(textOf(noRef)).toContain("missing_ref");
    expect(provide).not.toHaveBeenCalled();

    const denied = await answerHarnessVaultAction(
      { action: "request", ref: { source: "vault", provider: "player-one", id: "item-9" } },
      harnessContext,
      { provide },
    );
    expect(textOf(denied)).toContain("Not granted.");
  });
});
