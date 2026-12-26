import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReplyPayload } from "../auto-reply/types.js";
import { CONTACT_FAILURE_TEXT } from "../canon/contact-failure.js";
import type { CliDeps } from "../cli/deps.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { defaultRuntime, type RuntimeEnv } from "../runtime.js";

const mocks = vi.hoisted(() => ({
  deliverOutboundPayloads: vi.fn(async () => []),
  getChannelPlugin: vi.fn(() => ({})),
  resolveOutboundTarget: vi.fn(() => ({ ok: true as const, to: "+15551234567" })),
  persistChatRequestFailureInSessionLane: vi.fn(async (_params: Record<string, unknown>) => ({ ok: true })),
}));

vi.mock("../channels/plugins/index.js", () => ({
  getChannelPlugin: mocks.getChannelPlugin,
  listChannelPlugins: () => [],
  normalizeChannelId: (value: string) => value,
}));

vi.mock("../gateway/chat-request-failure.js", () => ({
  persistChatRequestFailureInSessionLane: mocks.persistChatRequestFailureInSessionLane,
}));

vi.mock("../infra/outbound/deliver.js", () => ({
  deliverOutboundPayloads: mocks.deliverOutboundPayloads,
}));

vi.mock("../infra/outbound/targets.js", async () => {
  const actual = await vi.importActual<typeof import("../infra/outbound/targets.js")>("../infra/outbound/targets.js");
  return {
    ...actual,
    resolveOutboundTarget: mocks.resolveOutboundTarget,
  };
});

const { deliverAgentCommandResult } = await import("./agent/delivery.js");

describe("deliverAgentCommandResult", () => {
  function createRuntime(): RuntimeEnv {
    return {
      log: vi.fn(),
      error: vi.fn(),
    } as unknown as RuntimeEnv;
  }

  function createResult(text = "hi") {
    return {
      payloads: [{ text }],
      meta: { durationMs: 1 },
    };
  }

  async function runDelivery(params: {
    opts: Record<string, unknown>;
    outboundSession?: { key?: string; agentId?: string };
    sessionEntry?: SessionEntry;
    runtime?: RuntimeEnv;
    resultText?: string;
    payloads?: ReplyPayload[];
  }) {
    const cfg = {} as PlayerOneConfig;
    const deps = {} as CliDeps;
    const runtime = params.runtime ?? createRuntime();
    const result = params.payloads
      ? {
          payloads: params.payloads,
          meta: { durationMs: 1 },
        }
      : createResult(params.resultText);

    await deliverAgentCommandResult({
      cfg,
      deps,
      runtime,
      opts: params.opts as never,
      outboundSession: params.outboundSession,
      sessionEntry: params.sessionEntry,
      result,
      payloads: result.payloads,
    });

    return { runtime };
  }

  beforeEach(() => {
    mocks.deliverOutboundPayloads.mockClear();
    mocks.resolveOutboundTarget.mockClear();
  });

  it("prefers explicit accountId for outbound delivery", async () => {
    await runDelivery({
      opts: {
        message: "hello",
        deliver: true,
        channel: "whatsapp",
        accountId: "kev",
        to: "+15551234567",
      },
      sessionEntry: {
        lastAccountId: "default",
      } as SessionEntry,
    });

    expect(mocks.deliverOutboundPayloads).toHaveBeenCalledWith(expect.objectContaining({ accountId: "kev" }));
  });

  it("falls back to session accountId for implicit delivery", async () => {
    await runDelivery({
      opts: {
        message: "hello",
        deliver: true,
        channel: "whatsapp",
      },
      sessionEntry: {
        lastAccountId: "legacy",
        lastChannel: "whatsapp",
      } as SessionEntry,
    });

    expect(mocks.deliverOutboundPayloads).toHaveBeenCalledWith(expect.objectContaining({ accountId: "legacy" }));
  });

  it("does not infer accountId for explicit delivery targets", async () => {
    await runDelivery({
      opts: {
        message: "hello",
        deliver: true,
        channel: "whatsapp",
        to: "+15551234567",
        deliveryTargetMode: "explicit",
      },
      sessionEntry: {
        lastAccountId: "legacy",
      } as SessionEntry,
    });

    expect(mocks.resolveOutboundTarget).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: undefined, mode: "explicit" }),
    );
    expect(mocks.deliverOutboundPayloads).toHaveBeenCalledWith(expect.objectContaining({ accountId: undefined }));
  });

  it("skips session accountId when channel differs", async () => {
    await runDelivery({
      opts: {
        message: "hello",
        deliver: true,
        channel: "whatsapp",
      },
      sessionEntry: {
        lastAccountId: "legacy",
        lastChannel: "telegram",
      } as SessionEntry,
    });

    expect(mocks.resolveOutboundTarget).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: undefined, channel: "whatsapp" }),
    );
  });

  it("uses session last channel when none is provided", async () => {
    await runDelivery({
      opts: {
        message: "hello",
        deliver: true,
      },
      sessionEntry: {
        lastChannel: "telegram",
        lastTo: "123",
      } as SessionEntry,
    });

    expect(mocks.resolveOutboundTarget).toHaveBeenCalledWith(
      expect.objectContaining({ channel: "telegram", to: "123" }),
    );
  });

  it("uses reply overrides for delivery routing", async () => {
    await runDelivery({
      opts: {
        message: "hello",
        deliver: true,
        to: "+15551234567",
        replyTo: "#reports",
        replyChannel: "slack",
        replyAccountId: "ops",
      },
      sessionEntry: {
        lastChannel: "telegram",
        lastTo: "123",
        lastAccountId: "legacy",
      } as SessionEntry,
    });

    expect(mocks.resolveOutboundTarget).toHaveBeenCalledWith(
      expect.objectContaining({ channel: "slack", to: "#reports", accountId: "ops" }),
    );
  });

  it("uses runContext turn source over stale session last route", async () => {
    await runDelivery({
      opts: {
        message: "hello",
        deliver: true,
        runContext: {
          messageChannel: "whatsapp",
          currentChannelId: "+15559876543",
          accountId: "work",
        },
      },
      sessionEntry: {
        lastChannel: "slack",
        lastTo: "U_WRONG",
        lastAccountId: "wrong",
      } as SessionEntry,
    });

    expect(mocks.resolveOutboundTarget).toHaveBeenCalledWith(
      expect.objectContaining({ channel: "whatsapp", to: "+15559876543", accountId: "work" }),
    );
  });

  it("does not reuse session lastTo when runContext source omits currentChannelId", async () => {
    await runDelivery({
      opts: {
        message: "hello",
        deliver: true,
        runContext: {
          messageChannel: "whatsapp",
        },
      },
      sessionEntry: {
        lastChannel: "slack",
        lastTo: "U_WRONG",
      } as SessionEntry,
    });

    expect(mocks.resolveOutboundTarget).toHaveBeenCalledWith(
      expect.objectContaining({ channel: "whatsapp", to: undefined }),
    );
  });

  it("uses caller-provided outbound session context when opts.sessionKey is absent", async () => {
    await runDelivery({
      opts: {
        message: "hello",
        deliver: true,
        channel: "whatsapp",
        to: "+15551234567",
      },
      outboundSession: {
        key: "agent:exec:hook:gmail:thread-1",
        agentId: "exec",
      },
    });

    expect(mocks.deliverOutboundPayloads).toHaveBeenCalledWith(
      expect.objectContaining({
        session: expect.objectContaining({
          key: "agent:exec:hook:gmail:thread-1",
          agentId: "exec",
        }),
      }),
    );
  });

  // Found on tenant-1a2b3c4e (v0.3.282 and v0.3.284): a teammate's replies sat in the tenant's gateway log as
  // untagged lines. Every turn that is not a web chat send (team chat, subagents, jobs, A2A and hosted
  // chats, voice, the HTTP APIs) runs with `defaultRuntime`, whose log is the gateway's own stdout, and
  // this function echoed each reply there. Only the CLI, which asked to see the reply, may print it.
  describe("chat text stays out of the process log", () => {
    const reply = "zz-logpriv reply 41c9: the figures are ready";

    async function captureProcessOutput(run: () => Promise<void>): Promise<string> {
      vi.stubEnv("PLAYER_ONE_TEST_RUNTIME_LOG", "1");
      const written: string[] = [];
      const capture = ((chunk: unknown) => {
        written.push(String(chunk));
        return true;
      }) as typeof process.stdout.write;
      const spies = [
        vi.spyOn(process.stdout, "write").mockImplementation(capture),
        vi.spyOn(process.stderr, "write").mockImplementation(capture),
        ...(["log", "info", "warn", "error", "debug"] as const).map((method) =>
          vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
            written.push(args.map(String).join(" "));
          }),
        ),
      ];
      try {
        await run();
      } finally {
        for (const spy of spies) {
          spy.mockRestore();
        }
      }
      return written.join("\n");
    }

    it.each([
      ["a teammate turn", { deliver: false, sessionKey: "agent:main:subagent:helper-1" }],
      ["a subagent turn", { deliver: false, lane: "subagent", sessionKey: "agent:main:subagent:worker-1" }],
      [
        "an agent-to-agent step",
        { deliver: false, lane: "nested", sessionKey: "agent:main:main", runId: "run-zz", messageChannel: "webchat" },
      ],
      ["an ingress turn that set json", { deliver: false, json: true }],
      ["a turn delivered to a channel", { deliver: true, channel: "whatsapp", to: "+15551234567" }],
    ])("%s writes nothing of the reply", async (_label, opts) => {
      // The real delivery hands each payload it sends to onPayload; the mock does the same.
      mocks.deliverOutboundPayloads.mockImplementationOnce((async (params: {
        payloads: unknown[];
        onPayload?: (payload: unknown) => void;
      }) => {
        for (const payload of params.payloads) {
          params.onPayload?.(payload);
        }
        return [];
      }) as never);
      let returned: Awaited<ReturnType<typeof deliverAgentCommandResult>> | undefined;
      const output = await captureProcessOutput(async () => {
        returned = await deliverAgentCommandResult({
          cfg: {} as PlayerOneConfig,
          deps: {} as CliDeps,
          runtime: defaultRuntime,
          opts: { message: "zz-logpriv: summarise", ...opts } as never,
          outboundSession: undefined,
          sessionEntry: undefined,
          result: { payloads: [{ text: reply }], meta: { durationMs: 1 } },
          payloads: [{ text: reply }],
        });
      });

      expect(output).not.toContain("zz-logpriv");
      // The caller still gets the reply; only the log loses it.
      expect(returned?.payloads[0]?.text).toBe(reply);
    });

    it("prints the reply for the CLI, which asked to see it", async () => {
      const output = await captureProcessOutput(async () => {
        await deliverAgentCommandResult({
          cfg: {} as PlayerOneConfig,
          deps: {} as CliDeps,
          runtime: defaultRuntime,
          opts: { message: "zz-logpriv: summarise", deliver: false, printReply: true } as never,
          outboundSession: undefined,
          sessionEntry: undefined,
          result: { payloads: [{ text: reply }], meta: { durationMs: 1 } },
          payloads: [{ text: reply }],
        });
      });

      expect(output).toContain(reply);
    });
  });

  it("preserves audioAsVoice in JSON output envelopes", async () => {
    const runtime = createRuntime();
    await runDelivery({
      runtime,
      payloads: [{ text: "voice caption", mediaUrl: "file:///tmp/clip.mp3", audioAsVoice: true }],
      opts: {
        message: "hello",
        deliver: false,
        json: true,
        printReply: true,
      },
    });

    expect(runtime.log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String((runtime.log as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]))).toEqual({
      payloads: [
        {
          text: "voice caption",
          mediaUrl: "file:///tmp/clip.mp3",
          mediaUrls: ["file:///tmp/clip.mp3"],
          audioAsVoice: true,
        },
      ],
      meta: { durationMs: 1 },
    });
  });

  it.each([
    ["the owner", true, { deliver: true }, "HTTP 500: upstream failed", 0],
    ["an outside contact", false, { deliver: true }, CONTACT_FAILURE_TEXT, 1],
    ["the owner, spoken", true, { deliver: false, replyIsSpoken: true }, "HTTP 500: upstream failed", 0],
    ["an outside contact, spoken", false, { deliver: false, replyIsSpoken: true }, CONTACT_FAILURE_TEXT, 1],
    ["an API caller", false, { deliver: false }, "HTTP 500: upstream failed", 0],
  ])("gives a failed run's reply as it is for %s", async (_name, senderIsOwner, how, told, cards) => {
    mocks.persistChatRequestFailureInSessionLane.mockClear();
    const payloads = [{ text: "HTTP 500: upstream failed", isError: true }];
    const out = await deliverAgentCommandResult({
      cfg: { commands: { ownerAllowFrom: ["whatsapp:+15551234567"] } } as PlayerOneConfig,
      deps: {} as CliDeps,
      runtime: createRuntime(),
      opts: { message: "hi", ...how, channel: "whatsapp", to: "+15551234567", senderIsOwner } as never,
      outboundSession: undefined,
      sessionEntry: undefined,
      sessionKey: "agent:main:main",
      result: { payloads, meta: { durationMs: 1, stopReason: "error" } },
      payloads,
    });
    expect(out.payloads.map((p) => p.text)).toEqual([told]);
    expect(mocks.persistChatRequestFailureInSessionLane).toHaveBeenCalledTimes(cards);
    if (cards > 0) {
      expect(mocks.persistChatRequestFailureInSessionLane).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionKey: "agent:main:main",
          cardOnly: true,
          rawError: "HTTP 500: upstream failed",
        }),
      );
    }
  });

  it("applies contact reply handling when an owner session delivers to an outside target", async () => {
    mocks.persistChatRequestFailureInSessionLane.mockClear();
    mocks.resolveOutboundTarget.mockReturnValueOnce({ ok: true as const, to: "+15559999999" });
    const payloads = [{ text: "HTTP 500: upstream failed", isError: true }];
    const out = await deliverAgentCommandResult({
      cfg: { commands: { ownerAllowFrom: ["whatsapp:+15551234567"] } } as PlayerOneConfig,
      deps: {} as CliDeps,
      runtime: createRuntime(),
      opts: { message: "hi", deliver: true, channel: "whatsapp", to: "+15559999999", senderIsOwner: true } as never,
      outboundSession: undefined,
      sessionEntry: undefined,
      sessionKey: "agent:main:main",
      result: { payloads, meta: { durationMs: 1, stopReason: "error" } },
      payloads,
    });
    expect(out.payloads.map((p) => p.text)).toEqual([CONTACT_FAILURE_TEXT]);
    expect(mocks.persistChatRequestFailureInSessionLane).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        sessionKey: "agent:main:main",
        cardOnly: true,
        rawError: "HTTP 500: upstream failed",
      }),
    );
  });

  it.each([
    ["the owner", true, ["ok", "⚠️ Message failed"]],
    ["an outside contact", false, ["ok"]],
  ])("sends an answer with a tool failure beside it as %s reads it", async (_name, senderIsOwner, told) => {
    const payloads = [{ text: "ok" }, { text: "⚠️ Message failed", isError: true }];
    const out = await deliverAgentCommandResult({
      cfg: { commands: { ownerAllowFrom: ["whatsapp:+15551234567"] } } as PlayerOneConfig,
      deps: {} as CliDeps,
      runtime: createRuntime(),
      opts: { message: "hi", deliver: true, channel: "whatsapp", to: "+15551234567", senderIsOwner } as never,
      outboundSession: undefined,
      sessionEntry: undefined,
      result: { payloads, meta: { durationMs: 1 } },
      payloads,
    });
    expect(out.payloads.map((p) => p.text)).toEqual(told);
  });

  describe("repin notice", () => {
    const notice = { oldModel: "t-route/probe", newModel: "openai-codex/gpt-6-sol", reason: "No account.", at: 500 };
    const line = "Switched from t-route/probe to openai-codex/gpt-6-sol: No account.";

    beforeEach(() => {
      // Earlier cases queue a one-shot send they never reach; drop it so these see their own.
      mocks.deliverOutboundPayloads.mockReset();
      mocks.deliverOutboundPayloads.mockImplementation(async () => []);
    });

    async function deliverWith(
      opts: Record<string, unknown>,
      sessionEntry: SessionEntry,
      cfg: PlayerOneConfig = { commands: { ownerAllowFrom: ["whatsapp:+15551234567"] } } as PlayerOneConfig,
    ) {
      const result = createResult("ok");
      return await deliverAgentCommandResult({
        cfg,
        deps: {} as CliDeps,
        runtime: createRuntime(),
        opts: opts as never,
        outboundSession: undefined,
        sessionEntry,
        result,
        payloads: result.payloads,
      });
    }

    it("returns the line ahead of an API reply and marks it shown, keeping repinNotice", async () => {
      const entry = { repinNotice: notice } as SessionEntry;
      const out = await deliverWith({ message: "hi", deliver: false }, entry);
      expect(out.payloads.map((p) => p.text)).toEqual([line, "ok"]);
      expect(entry.repinNoticeSentAt).toBe(500);
      expect(entry.repinNotice).toEqual(notice);
      const again = await deliverWith({ message: "hi", deliver: false }, entry);
      expect(again.payloads.map((p) => p.text)).toEqual(["ok"]);
    });

    it("keeps the line off a reply that is read aloud, for the chat's next written one", async () => {
      const entry = { repinNotice: notice } as SessionEntry;
      const spoken = await deliverWith({ message: "hi", deliver: false, replyIsSpoken: true }, entry);
      expect(spoken.payloads.map((p) => p.text)).toEqual(["ok"]);
      expect(entry.repinNoticeSentAt).toBeUndefined();
      const written = await deliverWith({ message: "hi", deliver: false }, entry);
      expect(written.payloads.map((p) => p.text)).toEqual([line, "ok"]);
    });

    it("sends the line with a delivered reply, and marks it only after the send", async () => {
      const entry = { repinNotice: notice } as SessionEntry;
      mocks.deliverOutboundPayloads.mockImplementationOnce((async (params: { payloads: { text?: string }[] }) => {
        expect(params.payloads.map((p) => p.text)).toEqual([line, "ok"]);
        expect(entry.repinNoticeSentAt).toBeUndefined();
        return [];
      }) as never);
      await deliverWith({ message: "hi", deliver: true, channel: "whatsapp", to: "+15551234567" }, entry);
      expect(entry.repinNoticeSentAt).toBe(500);
    });

    it("keeps the notice for the next reply when the send throws or reports an error", async () => {
      const entry = { repinNotice: notice } as SessionEntry;
      mocks.deliverOutboundPayloads.mockRejectedValueOnce(new Error("send failed"));
      await expect(
        deliverWith({ message: "hi", deliver: true, channel: "whatsapp", to: "+15551234567" }, entry),
      ).rejects.toThrow("send failed");
      expect(entry.repinNoticeSentAt).toBeUndefined();

      mocks.deliverOutboundPayloads.mockImplementationOnce((async (params: { onError?: (e: unknown) => void }) => {
        params.onError?.(new Error("best effort failure"));
        return [];
      }) as never);
      await deliverWith(
        { message: "hi", deliver: true, bestEffortDeliver: true, channel: "whatsapp", to: "+15551234567" },
        entry,
      );
      expect(entry.repinNoticeSentAt).toBeUndefined();
    });

    it("leaves the line out of an outside contact's reply, and keeps it for the owner's next one", async () => {
      const entry = { repinNotice: notice } as SessionEntry;
      const whatsapp = { message: "hi", deliver: true, channel: "whatsapp", to: "+15551234567" };
      const contact = { ...whatsapp, messageChannel: "whatsapp", senderIsOwner: false };
      expect((await deliverWith(contact, entry)).payloads.map((p) => p.text)).toEqual(["ok"]);
      expect(entry.repinNoticeSentAt).toBeUndefined();
      // Even when senderIsOwner is true, an outside delivery target does not receive the notice.
      mocks.resolveOutboundTarget.mockReturnValueOnce({ ok: true as const, to: "+15559999999" });
      expect((await deliverWith({ ...whatsapp, to: "+15559999999" }, entry)).payloads.map((p) => p.text)).toEqual([
        "ok",
      ]);
      expect(entry.repinNoticeSentAt).toBeUndefined();
      expect((await deliverWith(whatsapp, entry)).payloads.map((p) => p.text)).toEqual([line, "ok"]);
    });

    describe("pool fence line", () => {
      const fenced = {
        active: true,
        pinnedModel: "openai/gpt-5",
        fallbackModel: "anthropic/claude-sonnet-4-6",
        reason: "No account for openai/gpt-5 is in Pool #2.",
        poolFence: true,
      } as const;
      const fenceLine =
        "Switched from openai/gpt-5 to anthropic/claude-sonnet-4-6 for this turn: No account for openai/gpt-5 is in Pool #2.";
      const whatsapp = { message: "hi", deliver: true, channel: "whatsapp", to: "+15551234567" };

      it("carries the line once on an API reply", async () => {
        const entry = { temporaryFallback: { ...fenced } } as SessionEntry;
        const out = await deliverWith({ message: "hi", deliver: false }, entry);
        expect(out.payloads.map((p) => p.text)).toEqual([fenceLine, "ok"]);
        const again = await deliverWith({ message: "hi", deliver: false }, entry);
        expect(again.payloads.map((p) => p.text)).toEqual(["ok"]);
      });

      it("sends the line with a delivered reply once, and keeps it pending when the send fails", async () => {
        const entry = { temporaryFallback: { ...fenced } } as SessionEntry;
        mocks.deliverOutboundPayloads.mockImplementationOnce((async (params: { onError?: (e: unknown) => void }) => {
          params.onError?.(new Error("best effort failure"));
          return [];
        }) as never);
        await deliverWith({ ...whatsapp, bestEffortDeliver: true }, entry);
        expect(entry.poolFenceNoticeSentKey).toBeUndefined();

        mocks.deliverOutboundPayloads.mockImplementationOnce((async (params: { payloads: { text?: string }[] }) => {
          expect(params.payloads.map((p) => p.text)).toEqual([fenceLine, "ok"]);
          return [];
        }) as never);
        await deliverWith(whatsapp, entry);
        expect(entry.poolFenceNoticeSentKey).toBeDefined();

        mocks.deliverOutboundPayloads.mockImplementationOnce((async (params: { payloads: { text?: string }[] }) => {
          expect(params.payloads.map((p) => p.text)).toEqual(["ok"]);
          return [];
        }) as never);
        await deliverWith(whatsapp, entry);
        expect(mocks.deliverOutboundPayloads).toHaveBeenCalledTimes(3);
      });
    });
  });
});
