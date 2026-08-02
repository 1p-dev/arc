import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  mutate: vi.fn(),
  reconcileTitle: vi.fn(),
  setTitle: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/config-runtime", () => ({
  loadConfig: () => ({}),
  resolveStorePath: (_store: string | undefined, options: { agentId: string }) =>
    `C:/test-state/agents/${options.agentId}/sessions/sessions.json`,
  SessionStore: {
    mutate: mocks.mutate,
    reconcileTitle: mocks.reconcileTitle,
    setTitle: mocks.setTitle,
    refreshTitleCache: vi.fn(),
  },
}));

import { seedAuthoritativeSessionTitle } from "../../plugin/src/session-title-authority.js";

const SESSION_KEY = "agent:main:aa:pristine";
const STORE_PATH = "C:/test-state/agents/main/sessions/sessions.json";

beforeEach(() => {
  mocks.mutate.mockReset();
  mocks.reconcileTitle.mockReset();
  mocks.setTitle.mockReset();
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
