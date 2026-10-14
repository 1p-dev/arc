import { beforeEach, describe, expect, it, vi } from "vitest";
import { CHROME_MCP_ATTACH_READY_WINDOW_MS } from "./cdp-timeouts.js";
import {
  buildChromeMcpArgs,
  CHROME_MCP_FAILURE_RETRY_DELAY_MS,
  closeChromeMcpSession,
  closeChromeMcpSessionVerified,
  evaluateChromeMcpScript,
  focusChromeMcpTab,
  listChromeMcpSessions,
  listChromeMcpTabs,
  navigateChromeMcpPage,
  openChromeMcpTab,
  pressChromeMcpKey,
  resetChromeMcpSessionsForTest,
  resumeChromeMcpSessions,
  setChromeMcpSessionFactoryForTest,
  stopAllChromeMcpSessions,
} from "./chrome-mcp.js";

type ToolCall = {
  name: string;
  arguments?: Record<string, unknown>;
};

type ChromeMcpSessionFactory = Exclude<Parameters<typeof setChromeMcpSessionFactoryForTest>[0], null>;
type ChromeMcpSession = Awaited<ReturnType<ChromeMcpSessionFactory>>;

function createFakeSession(): ChromeMcpSession {
  const callTool = vi.fn(async ({ name }: ToolCall) => {
    if (name === "list_pages") {
      return {
        content: [
          {
            type: "text",
            text: [
              "## Pages",
              "1: https://developer.chrome.com/blog/chrome-devtools-mcp-debug-your-browser-session [selected]",
              "2: https://github.com/openclaw/openclaw/pull/45318",
            ].join("\n"),
          },
        ],
      };
    }
    if (name === "new_page") {
      return {
        content: [
          {
            type: "text",
            text: [
              "## Pages",
              "1: https://developer.chrome.com/blog/chrome-devtools-mcp-debug-your-browser-session",
              "2: https://github.com/openclaw/openclaw/pull/45318",
              "3: https://example.com/ [selected]",
            ].join("\n"),
          },
        ],
      };
    }
    if (name === "evaluate_script") {
      return {
        content: [
          {
            type: "text",
            text: "```json\n123\n```",
          },
        ],
      };
    }
    throw new Error(`unexpected tool ${name}`);
  });

  return {
    client: {
      callTool,
      listTools: vi.fn().mockResolvedValue({ tools: [{ name: "list_pages" }] }),
      close: vi.fn().mockResolvedValue(undefined),
      connect: vi.fn().mockResolvedValue(undefined),
    },
    transport: {
      pid: 123,
    },
    ready: Promise.resolve(),
  } as unknown as ChromeMcpSession;
}

describe("chrome MCP page parsing", () => {
  beforeEach(async () => {
    await resetChromeMcpSessionsForTest();
  });

  it("parses list_pages text responses when structuredContent is missing", async () => {
    const factory: ChromeMcpSessionFactory = async () => createFakeSession();
    setChromeMcpSessionFactoryForTest(factory);

    const tabs = await listChromeMcpTabs("chrome-live");

    expect(tabs).toEqual([
      {
        targetId: "1",
        title: "",
        url: "https://developer.chrome.com/blog/chrome-devtools-mcp-debug-your-browser-session",
        type: "page",
      },
      {
        targetId: "2",
        title: "",
        url: "https://github.com/openclaw/openclaw/pull/45318",
        type: "page",
      },
    ]);
  });

  it("tracks session creation, activity, and idle time", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000);
      setChromeMcpSessionFactoryForTest(async () => createFakeSession());

      await listChromeMcpTabs("chrome-live", "/tmp/brave-profile");

      expect(listChromeMcpSessions(5_000)).toEqual([
        expect.objectContaining({
          profile: "chrome-live",
          userDataDir: "/tmp/brave-profile",
          transportPid: 123,
          createdAtMs: 1_000,
          lastUsedAtMs: 1_001,
          ageMs: 4_000,
          idleMs: 3_999,
          ready: true,
          activeCalls: 0,
        }),
      ]);

      vi.setSystemTime(2_000);
      await listChromeMcpTabs("chrome-live", "/tmp/brave-profile");
      expect(listChromeMcpSessions(2_500)[0]?.lastUsedAtMs).toBe(2_000);
      expect(listChromeMcpSessions(2_500)[0]?.idleMs).toBe(500);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shares the session registry and admission gate across duplicated runtime chunks", async () => {
    setChromeMcpSessionFactoryForTest(async () => createFakeSession());
    await listChromeMcpTabs("chunk-shared", "/tmp/chrome-mcp-chunk-shared");

    vi.resetModules();
    const duplicate = await import("./chrome-mcp.js");
    expect(duplicate.listChromeMcpSessions()).toEqual([
      expect.objectContaining({
        profile: "chunk-shared",
        userDataDir: "/tmp/chrome-mcp-chunk-shared",
        ready: true,
      }),
    ]);

    await duplicate.stopAllChromeMcpSessions({ preventNew: true });
    await expect(listChromeMcpTabs("chunk-shared", "/tmp/chrome-mcp-chunk-shared")).rejects.toThrow(
      /runtime is stopping/,
    );
    expect(duplicate.listChromeMcpSessions()).toEqual([]);

    resumeChromeMcpSessions();
    await expect(duplicate.listChromeMcpTabs("chunk-shared", "/tmp/chrome-mcp-chunk-shared")).resolves.toHaveLength(2);
    expect(listChromeMcpSessions()).toHaveLength(1);

    await closeChromeMcpSessionVerified("chunk-shared", "/tmp/chrome-mcp-chunk-shared");
    expect(duplicate.listChromeMcpSessions()).toEqual([]);
  });

  it("marks a session active while an MCP tool call is in flight", async () => {
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const session = createFakeSession();
    session.client.callTool = vi.fn(async () => {
      started();
      await gate;
      return { content: [{ type: "text", text: "## Pages\n1: https://example.com" }] };
    }) as typeof session.client.callTool;
    setChromeMcpSessionFactoryForTest(async () => session);

    const tabsPromise = listChromeMcpTabs("chrome-live");
    await startedPromise;
    expect(listChromeMcpSessions()[0]?.activeCalls).toBe(1);

    release();
    await tabsPromise;
    expect(listChromeMcpSessions()[0]?.activeCalls).toBe(0);
  });

  it("refuses an automatic close after activity changed", async () => {
    setChromeMcpSessionFactoryForTest(async () => createFakeSession());
    await listChromeMcpTabs("chrome-live");
    const first = listChromeMcpSessions()[0];
    expect(first).toBeDefined();

    await listChromeMcpTabs("chrome-live");
    const result = await closeChromeMcpSessionVerified("chrome-live", undefined, {
      expectedLastUsedAtMs: first?.lastUsedAtMs,
      requireInactive: true,
    });

    expect(result).toMatchObject({ closed: false, skippedReason: "activity-changed" });
    expect(listChromeMcpSessions()).toHaveLength(1);
    await expect(closeChromeMcpSession("chrome-live")).resolves.toBe(true);
  });

  it("cancels and cleans up a session that is still attaching", async () => {
    let release!: () => void;
    let markStarted!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const factoryStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const session = createFakeSession();
    const close = vi.fn().mockResolvedValue(undefined);
    session.client.close = close as typeof session.client.close;
    setChromeMcpSessionFactoryForTest(async () => {
      markStarted();
      await gate;
      return session;
    });

    const tabsPromise = listChromeMcpTabs("chrome-live");
    await factoryStarted;
    const closePromise = closeChromeMcpSession("chrome-live");
    release();

    await expect(closePromise).resolves.toBe(true);
    await expect(tabsPromise).rejects.toThrow(/closed while attaching/);
    expect(close).toHaveBeenCalledTimes(1);
    expect(listChromeMcpSessions()).toHaveLength(0);
  });

  it("does not issue a tool call through a session closed before its activity lease", async () => {
    let markReady!: () => void;
    const first = createFakeSession();
    first.ready = new Promise<void>((resolve) => {
      markReady = resolve;
    });
    const second = createFakeSession();
    let factoryCalls = 0;
    setChromeMcpSessionFactoryForTest(async () => {
      factoryCalls += 1;
      return factoryCalls === 1 ? first : second;
    });

    const tabsPromise = listChromeMcpTabs("chrome-live");
    while (listChromeMcpSessions().length === 0) {
      await Promise.resolve();
    }
    await closeChromeMcpSession("chrome-live");
    markReady();

    await expect(tabsPromise).resolves.toHaveLength(2);
    // oxlint-disable-next-line typescript/unbound-method -- the assertion is about the mock itself; binding it would assert on a different function.
    expect(first.client.callTool).not.toHaveBeenCalled();
    // oxlint-disable-next-line typescript/unbound-method -- the assertion is about the mock itself; binding it would assert on a different function.
    expect(second.client.callTool).toHaveBeenCalledOnce();
    expect(factoryCalls).toBe(2);
  });

  it("blocks replacement sessions while shutdown drains the cache", async () => {
    setChromeMcpSessionFactoryForTest(async () => createFakeSession());
    await listChromeMcpTabs("chrome-live");

    await stopAllChromeMcpSessions({ preventNew: true });

    await expect(listChromeMcpTabs("chrome-live")).rejects.toThrow(/runtime is stopping/);
    expect(listChromeMcpSessions()).toHaveLength(0);

    resumeChromeMcpSessions();
    await expect(listChromeMcpTabs("chrome-live")).resolves.toHaveLength(2);
  });

  it("waits for an in-flight session close while shutdown drains the cache", async () => {
    let releaseClose = () => {};
    let markCloseStarted!: () => void;
    const closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    const closeStarted = new Promise<void>((resolve) => {
      markCloseStarted = resolve;
    });
    const session = createFakeSession();
    session.client.close = vi.fn(async () => {
      markCloseStarted();
      await closeGate;
    }) as typeof session.client.close;
    setChromeMcpSessionFactoryForTest(async () => session);
    await listChromeMcpTabs("chrome-live");

    const closePromise = closeChromeMcpSessionVerified("chrome-live");
    await closeStarted;
    let shutdownFinished = false;
    const shutdownPromise = stopAllChromeMcpSessions({ preventNew: true }).then(() => {
      shutdownFinished = true;
    });

    try {
      await Promise.resolve();
      expect(shutdownFinished).toBe(false);
      releaseClose();
      await expect(closePromise).resolves.toMatchObject({ closed: true });
      await expect(shutdownPromise).resolves.toBeUndefined();
      expect(listChromeMcpSessions()).toEqual([]);
    } finally {
      releaseClose();
      resumeChromeMcpSessions();
    }
  });

  it("adds --userDataDir when an explicit Chromium profile path is configured", () => {
    expect(buildChromeMcpArgs("/tmp/brave-profile")).toEqual([
      "-y",
      "chrome-devtools-mcp@latest",
      "--autoConnect",
      "--experimentalStructuredContent",
      "--experimental-page-id-routing",
      "--userDataDir",
      "/tmp/brave-profile",
    ]);
  });

  it("parses new_page text responses and returns the created tab", async () => {
    const factory: ChromeMcpSessionFactory = async () => createFakeSession();
    setChromeMcpSessionFactoryForTest(factory);

    const tab = await openChromeMcpTab("chrome-live", "https://example.com/");

    expect(tab).toEqual({
      targetId: "3",
      title: "",
      url: "https://example.com/",
      type: "page",
    });
  });

  it("parses evaluate_script text responses when structuredContent is missing", async () => {
    const factory: ChromeMcpSessionFactory = async () => createFakeSession();
    setChromeMcpSessionFactoryForTest(factory);

    const result = await evaluateChromeMcpScript({
      profileName: "chrome-live",
      targetId: "1",
      fn: "() => 123",
    });

    expect(result).toBe(123);
  });

  it("surfaces MCP tool errors instead of JSON parse noise", async () => {
    const factory: ChromeMcpSessionFactory = async () => {
      const session = createFakeSession();
      const callTool = vi.fn(async ({ name }: ToolCall) => {
        if (name === "evaluate_script") {
          return {
            content: [
              {
                type: "text",
                text: "Cannot read properties of null (reading 'value')",
              },
            ],
            isError: true,
          };
        }
        throw new Error(`unexpected tool ${name}`);
      });
      session.client.callTool = callTool as typeof session.client.callTool;
      return session;
    };
    setChromeMcpSessionFactoryForTest(factory);

    await expect(
      evaluateChromeMcpScript({
        profileName: "chrome-live",
        targetId: "1",
        fn: "() => document.getElementById('missing').value",
      }),
    ).rejects.toThrow(/Cannot read properties of null/);
  });

  it("reuses a single pending session for concurrent requests", async () => {
    let factoryCalls = 0;
    let releaseFactory!: () => void;
    const factoryGate = new Promise<void>((resolve) => {
      releaseFactory = resolve;
    });

    const factory: ChromeMcpSessionFactory = async () => {
      factoryCalls += 1;
      await factoryGate;
      return createFakeSession();
    };
    setChromeMcpSessionFactoryForTest(factory);

    const tabsPromise = listChromeMcpTabs("chrome-live");
    const evalPromise = evaluateChromeMcpScript({
      profileName: "chrome-live",
      targetId: "1",
      fn: "() => 123",
    });

    releaseFactory();
    const [tabs, result] = await Promise.all([tabsPromise, evalPromise]);

    expect(factoryCalls).toBe(1);
    expect(tabs).toHaveLength(2);
    expect(result).toBe(123);
  });

  it("preserves session after tool-level errors (isError)", async () => {
    let factoryCalls = 0;
    const factory: ChromeMcpSessionFactory = async () => {
      factoryCalls += 1;
      const session = createFakeSession();
      const callTool = vi.fn(async ({ name }: ToolCall) => {
        if (name === "evaluate_script") {
          return {
            content: [{ type: "text", text: "element not found" }],
            isError: true,
          };
        }
        if (name === "list_pages") {
          return {
            content: [{ type: "text", text: "## Pages\n1: https://example.com [selected]" }],
          };
        }
        throw new Error(`unexpected tool ${name}`);
      });
      session.client.callTool = callTool as typeof session.client.callTool;
      return session;
    };
    setChromeMcpSessionFactoryForTest(factory);

    // First call: tool error (isError: true) — should NOT destroy session
    await expect(
      evaluateChromeMcpScript({ profileName: "chrome-live", targetId: "1", fn: "() => null" }),
    ).rejects.toThrow(/element not found/);

    // Second call: should reuse the same session (factory called only once)
    const tabs = await listChromeMcpTabs("chrome-live");
    expect(factoryCalls).toBe(1);
    expect(tabs).toHaveLength(1);
  });

  it("destroys session on transport errors so next call reconnects", async () => {
    let factoryCalls = 0;
    const factory: ChromeMcpSessionFactory = async () => {
      factoryCalls += 1;
      const session = createFakeSession();
      if (factoryCalls === 1) {
        // First session: transport error (callTool throws)
        const callTool = vi.fn(async () => {
          throw new Error("connection reset");
        });
        session.client.callTool = callTool as typeof session.client.callTool;
      }
      return session;
    };
    setChromeMcpSessionFactoryForTest(factory);

    // First call: transport error — should destroy session
    await expect(listChromeMcpTabs("chrome-live")).rejects.toThrow(/connection reset/);

    // Second call: should create a new session (factory called twice)
    const tabs = await listChromeMcpTabs("chrome-live");
    expect(factoryCalls).toBe(2);
    expect(tabs).toHaveLength(2);
  });

  it("creates a fresh session when userDataDir changes for the same profile", async () => {
    const createdSessions: ChromeMcpSession[] = [];
    const closeMocks: Array<ReturnType<typeof vi.fn>> = [];
    const factoryCalls: Array<{ profileName: string; userDataDir?: string }> = [];
    const factory: ChromeMcpSessionFactory = async (profileName, userDataDir) => {
      factoryCalls.push({ profileName, userDataDir });
      const session = createFakeSession();
      const closeMock = vi.fn().mockResolvedValue(undefined);
      session.client.close = closeMock as typeof session.client.close;
      createdSessions.push(session);
      closeMocks.push(closeMock);
      return session;
    };
    setChromeMcpSessionFactoryForTest(factory);

    await listChromeMcpTabs("chrome-live", "/tmp/brave-a");
    await listChromeMcpTabs("chrome-live", "/tmp/brave-b");

    expect(factoryCalls).toEqual([
      { profileName: "chrome-live", userDataDir: "/tmp/brave-a" },
      { profileName: "chrome-live", userDataDir: "/tmp/brave-b" },
    ]);
    expect(createdSessions).toHaveLength(2);
    expect(closeMocks[0]).toHaveBeenCalledTimes(1);
    expect(closeMocks[1]).not.toHaveBeenCalled();
  });

  it("backs off briefly after a failed attach before allowing a retry", async () => {
    vi.useFakeTimers();
    try {
      let factoryCalls = 0;
      const factory: ChromeMcpSessionFactory = async () => {
        factoryCalls += 1;
        if (factoryCalls === 1) {
          throw new Error("attach failed");
        }
        return createFakeSession();
      };
      setChromeMcpSessionFactoryForTest(factory);

      await expect(listChromeMcpTabs("chrome-live")).rejects.toThrow(/attach failed/);
      await expect(listChromeMcpTabs("chrome-live")).rejects.toThrow(/attach failed/);
      expect(factoryCalls).toBe(1);

      await vi.advanceTimersByTimeAsync(CHROME_MCP_FAILURE_RETRY_DELAY_MS);
      const tabs = await listChromeMcpTabs("chrome-live");
      expect(factoryCalls).toBe(2);
      expect(tabs).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes a Chrome MCP session whose attach readiness exceeds the budget", async () => {
    vi.useFakeTimers();
    try {
      const session = createFakeSession();
      const close = vi.fn().mockResolvedValue(undefined);
      session.client.close = close as typeof session.client.close;
      session.ready = new Promise<void>(() => {});
      setChromeMcpSessionFactoryForTest(async () => session);

      const tabsPromise = listChromeMcpTabs("chrome-live");
      const rejection = expect(tabsPromise).rejects.toThrow(/timed out after 8000ms/);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(CHROME_MCP_ATTACH_READY_WINDOW_MS);

      await rejection;
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

// A fake that also answers the tools named in `extra`; the list comes from the shared fake.
function sessionAnswering(extra: Record<string, () => unknown>) {
  const session = createFakeSession();
  const lister = createFakeSession();
  const callTool = vi.fn(async (call: ToolCall) =>
    call.name in extra ? extra[call.name]() : await lister.client.callTool(call as never),
  );
  session.client.callTool = callTool as unknown as typeof session.client.callTool;
  const namesCalled = () => callTool.mock.calls.map(([call]) => call);
  return { session, namesCalled };
}

describe("chrome MCP press_key", () => {
  beforeEach(async () => {
    await resetChromeMcpSessionsForTest();
  });

  it("sends press_key the key in Playwright's spelling, chords included", async () => {
    const { session, namesCalled } = sessionAnswering({ press_key: () => ({ content: [] }) });
    setChromeMcpSessionFactoryForTest(async () => session);

    await pressChromeMcpKey({ profileName: "chrome-live", targetId: "1", key: "Esc" });
    await pressChromeMcpKey({ profileName: "chrome-live", targetId: "1", key: "cmd+shift+r" });

    const keys = namesCalled()
      .filter((call) => call.name === "press_key")
      .map((call) => call.arguments?.key);
    expect(keys).toEqual(["Escape", "Meta+Shift+r"]);
  });

  it("refuses an unknown key before calling press_key", async () => {
    const { session, namesCalled } = sessionAnswering({ press_key: () => ({ content: [] }) });
    setChromeMcpSessionFactoryForTest(async () => session);

    await expect(pressChromeMcpKey({ profileName: "chrome-live", targetId: "1", key: "Entr" })).rejects.toThrow(
      /^Unknown key "Entr"\. Did you mean "Enter"\?/,
    );
    expect(namesCalled().some((call) => call.name === "press_key")).toBe(false);
  });
});

describe("chrome MCP missing tabs", () => {
  beforeEach(async () => {
    await resetChromeMcpSessionsForTest();
  });

  it("names the open pages when a page it navigated is no longer listed", async () => {
    const { session } = sessionAnswering({ navigate_page: () => ({ content: [] }) });
    setChromeMcpSessionFactoryForTest(async () => session);

    const navigation = navigateChromeMcpPage({
      profileName: "chrome-live",
      targetId: "9",
      url: "https://example.com/",
    });

    await expect(navigation).rejects.toThrow(/^tab not found: "9" is not an open tab in this profile\./);
    await expect(navigation).rejects.toThrow(
      /Open tabs: 1 https:\/\/developer\.chrome\.com\/blog\/chrome-devtools-mcp-debug-your-browser-session; 2 https:\/\/github\.com\/player-one\/player-one\/pull\/45318\./,
    );
  });

  it("says what a tab id of this browser looks like when the id is not one", async () => {
    setChromeMcpSessionFactoryForTest(async () => createFakeSession());

    await expect(focusChromeMcpTab("chrome-live", "A1B2C3")).rejects.toThrow(
      /^tab not found: "A1B2C3" is not a tab id of this browser, whose tabs are numbered\. List them \(action tabs\)/,
    );
  });
});
