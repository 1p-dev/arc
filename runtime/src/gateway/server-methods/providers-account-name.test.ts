import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { providersHandlers } from "./providers.js";

const mocks = vi.hoisted(() => ({
  updateAuthProfileStoreWithLock: vi.fn(),
}));

vi.mock("../../agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/store.js")>()),
  updateAuthProfileStoreWithLock: mocks.updateAuthProfileStoreWithLock,
}));

type Result = { ok: boolean; payload?: unknown; error?: { message?: string } };

async function invoke(params: Record<string, unknown>): Promise<Result> {
  let result: Result | undefined;
  const handler = providersHandlers["providers.setAccountName"];
  await handler({
    params,
    respond: (ok: boolean, payload?: unknown, error?: unknown) => {
      result = { ok, payload, error } as Result;
    },
  } as never);
  if (!result) {
    throw new Error("handler did not respond");
  }
  return result;
}

describe("providers.setAccountName", () => {
  let store: AuthProfileStore;

  beforeEach(() => {
    store = {
      version: 1,
      profiles: {
        "openai-codex:default": {
          type: "oauth",
          provider: "openai-codex",
          expires: 1,
          metadata: { plan: "pro" },
        },
      },
    };
    mocks.updateAuthProfileStoreWithLock.mockImplementation(
      async ({ updater }: { updater: (value: AuthProfileStore) => boolean }) => {
        updater(store);
        return store;
      },
    );
  });

  it("persists a trimmed account name without replacing other metadata", async () => {
    const result = await invoke({ profileId: "openai-codex:default", name: "  D2  " });

    expect(result.ok).toBe(true);
    expect(store.profiles["openai-codex:default"]?.metadata).toEqual({
      plan: "pro",
      displayName: "D2",
    });
    expect(result.payload).toMatchObject({ name: "D2" });
  });

  it("clears a name and rejects unknown accounts", async () => {
    store.profiles["openai-codex:default"].metadata = {
      plan: "pro",
      displayName: "D2",
    };
    expect((await invoke({ profileId: "openai-codex:default", name: null })).ok).toBe(true);
    expect(store.profiles["openai-codex:default"]?.metadata).toEqual({ plan: "pro" });

    const missing = await invoke({ profileId: "openai-codex:missing", name: "D3" });
    expect(missing.ok).toBe(false);
    expect(missing.error?.message).toMatch(/unknown provider account/);
  });

  it("renames and clears machine sign-in credentials (default home and named home) while keeping metadata", async () => {
    store.profiles["google-antigravity:node-pc"] = {
      type: "machine",
      provider: "google-antigravity",
      nodeId: "node-pc",
      email: "sam@example.com",
      status: "signed-in",
      statusAt: 100,
      metadata: { plan: "Google AI Ultra", computerName: "work-linux" },
    };
    store.profiles["google-antigravity:node-pc~agy-d2"] = {
      type: "machine",
      provider: "google-antigravity",
      nodeId: "node-pc",
      home: "agy-d2",
      email: "alex@example.com",
      status: "signed-in",
      statusAt: 100,
      metadata: { plan: "Google AI Ultra", computerName: "work-linux" },
    };

    const renamedDefault = await invoke({ profileId: "google-antigravity:node-pc", name: "  Antigravity d1  " });
    expect(renamedDefault.ok).toBe(true);
    expect(renamedDefault.payload).toMatchObject({ profileId: "google-antigravity:node-pc", name: "Antigravity d1" });
    expect(store.profiles["google-antigravity:node-pc"]?.metadata).toEqual({
      plan: "Google AI Ultra",
      computerName: "work-linux",
      displayName: "Antigravity d1",
    });

    const renamedHome = await invoke({ profileId: "google-antigravity:node-pc~agy-d2", name: "Antigravity d2" });
    expect(renamedHome.ok).toBe(true);
    expect(store.profiles["google-antigravity:node-pc~agy-d2"]?.metadata).toEqual({
      plan: "Google AI Ultra",
      computerName: "work-linux",
      displayName: "Antigravity d2",
    });

    const cleared = await invoke({ profileId: "google-antigravity:node-pc~agy-d2", name: null });
    expect(cleared.ok).toBe(true);
    expect(store.profiles["google-antigravity:node-pc~agy-d2"]?.metadata).toEqual({
      plan: "Google AI Ultra",
      computerName: "work-linux",
    });
  });
});
