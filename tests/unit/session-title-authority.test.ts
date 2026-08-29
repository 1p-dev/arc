import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  mutate: vi.fn(),
  reconcileTitle: vi.fn(),
  setTitle: vi.fn(),
  refreshTitleCache: vi.fn(),
}));

vi.mock("../../easyclaw/src/config/io.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadConfig: () => ({}),
}));

vi.mock("../../easyclaw/src/config/sessions.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveStorePath: (_store: string | undefined, options: { agentId: string }) =>
    `C:/test-state/agents/${options.agentId}/sessions/sessions.json`,
  SessionStore: {
    mutate: mocks.mutate,
    reconcileTitle: mocks.reconcileTitle,
    setTitle: mocks.setTitle,
    refreshTitleCache: mocks.refreshTitleCache,
  },
}));

import {
  reconcileAuthoritativeSessionTitle,
  refreshAuthoritativeSessionTitleCache,
  seedAuthoritativeSessionTitle,
  setAuthoritativeSessionTitle,
} from "../../easyclaw/src/sessions/session-title-authority.js";

const SESSION_KEY = "agent:main:aa:pristine";
const STORE_PATH = "C:/test-state/agents/main/sessions/sessions.json";

beforeEach(() => {
  mocks.mutate.mockReset();
  mocks.reconcileTitle.mockReset();
  mocks.setTitle.mockReset();
  mocks.refreshTitleCache.mockReset();
});

describe("store path resolution", () => {
  it("takes the agent from the key, prefers an explicit agent, and falls back to main", async () => {
    mocks.setTitle.mockResolvedValue({ state: "unchanged", current: null });
    mocks.reconcileTitle.mockResolvedValue({ state: "unchanged", current: null });
    mocks.refreshTitleCache.mockResolvedValue(true);

    await setAuthoritativeSessionTitle({ sessionKey: "agent:bay:aa:one", title: "T", source: "user" });
    expect(mocks.setTitle).toHaveBeenLastCalledWith(
      "C:/test-state/agents/bay/sessions/sessions.json",
      "agent:bay:aa:one",
      "T",
      "user",
    );

    await reconcileAuthoritativeSessionTitle("agent:bay:aa:one", " ops ");
    expect(mocks.reconcileTitle).toHaveBeenLastCalledWith(
      "C:/test-state/agents/ops/sessions/sessions.json",
      "agent:bay:aa:one",
    );

    await expect(refreshAuthoritativeSessionTitleCache("telegram:123")).resolves.toBe(true);
    expect(mocks.refreshTitleCache).toHaveBeenLastCalledWith(
      "C:/test-state/agents/main/sessions/sessions.json",
      "telegram:123",
    );
  });
});

describe("authoritative pristine title seeds", () => {
  it("creates a stable provisional sessions.db row before writing the system title", async () => {
    let created: { sessionId: string; updatedAt: number } | undefined;
    mocks.mutate.mockImplementation(async (_storePath, _sessionKey, mutate) => {
      created = mutate(undefined);
      return created;
    });
    mocks.reconcileTitle.mockResolvedValue({
      state: "unchanged",
      current: { title: null, titleSource: null, titleUpdatedAt: null },
    });
    mocks.setTitle.mockResolvedValue({
      state: "changed",
      current: {
        title: "New Agent",
        titleSource: "system",
        titleUpdatedAt: "2026-08-02T10:00:00.000Z",
      },
    });

    const result = await seedAuthoritativeSessionTitle({
      sessionKey: SESSION_KEY,
      title: "New Agent",
    });

    expect(created?.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(created?.updatedAt).toBeTypeOf("number");
    expect(mocks.reconcileTitle).toHaveBeenCalledWith(STORE_PATH, SESSION_KEY);
    expect(mocks.setTitle).toHaveBeenCalledWith(
      STORE_PATH,
      SESSION_KEY,
      "New Agent",
      "system",
    );
    expect(result.state).toBe("changed");
  });

  it("preserves an existing authority or imported legacy title", async () => {
    mocks.mutate.mockImplementation(async (_storePath, _sessionKey, mutate) =>
      mutate({ sessionId: "existing", updatedAt: 1 }),
    );
    const reconciled = {
      state: "unchanged" as const,
      current: {
        title: "Operator name",
        titleSource: "user" as const,
        titleUpdatedAt: "2026-08-02T10:00:00.000Z",
      },
    };
    mocks.reconcileTitle.mockResolvedValue(reconciled);

    const result = await seedAuthoritativeSessionTitle({
      sessionKey: SESSION_KEY,
      title: "New Agent",
    });

    expect(result).toBe(reconciled);
    expect(mocks.setTitle).not.toHaveBeenCalled();
  });
});
