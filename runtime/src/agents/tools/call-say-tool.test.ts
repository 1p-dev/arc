/**
 * `call_say` is the sandbox's whole voice surface, so what is pinned here is
 * the boundary rather than the plumbing: which control action each shape maps
 * to, that a refusal is truthful and posts nothing, and that no argument moves
 * the call it drives off the run's own chat.
 */
import { describe, expect, it, vi } from "vitest";
import type { VoiceSessionRecord } from "../../voice/sessions.js";
import type { PhoneLineRecord } from "../../voice/telephony/line-store.js";
import { createCallSayTool } from "./call-say-tool.js";
import type { PhoneLineToolDependencies } from "./phone-line-tool.js";

const CHAT = "agent:support:telephony:+447700900123";

const sayTemplate = { type: "say", content: "{{message}}" };
const recipe = {
  url: "{{controlUrl}}",
  actions: {
    say: sayTemplate,
    "say-and-end": { type: "say", content: "{{message}}", endCallAfterSpoken: true },
    end: { type: "end-call" },
  },
};

const line: PhoneLineRecord = {
  lineId: "line_aaaaaaaaaaaa",
  agentId: "support",
  provider: "vapi",
  mode: "brain",
  numbers: ["+442079460000"],
  operatorNumbers: [],
  control: recipe,
  apiKeyId: "ak_1",
  keyPrefix: "ek_abcdefghi",
  keyVaultItemId: "item-key",
  webhookSecretVaultItemId: "item-secret",
  legacyPlaintextSecret: false,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
};

const live = {
  agentId: "support",
  callId: "vapi-call-1",
  instanceId: "inst",
  sessionKey: CHAT,
  transport: "telephony",
  startedAt: "",
  updatedAt: "",
  metadata: {
    lineId: line.lineId,
    direction: "inbound",
    from: "+447700900123",
    provider: "vapi",
    controlUrl: "https://c.example.test/vapi-call-1/control",
  },
} as VoiceSessionRecord;

function deps(overrides: Partial<PhoneLineToolDependencies> = {}): Partial<PhoneLineToolDependencies> {
  return {
    loadConfig: (() => ({})) as unknown as PhoneLineToolDependencies["loadConfig"],
    getPhoneLine: vi.fn((lineId: string) => (lineId === line.lineId ? line : undefined)),
    getVoiceSession: vi.fn(() => live),
    resolveVaultRefsInHeaders: vi.fn(async (_lineId: string, headers?: Record<string, string>) => ({
      ...headers,
      authorization: "Bearer resolved",
    })),
    runPhoneLineControl: vi.fn(async () => ({ ok: true as const, status: 200, response: '{"provider":"body"}' })),
    ...overrides,
  };
}

/** The sandboxed run's own context: it is never a parameter. */
const sandboxRun = { agentId: "support", sessionKey: CHAT, senderIsOwner: false };

async function say(
  params: Record<string, unknown>,
  dependencies: Partial<PhoneLineToolDependencies> = deps(),
  options = sandboxRun,
): Promise<Record<string, unknown>> {
  const result = await createCallSayTool(options, dependencies).execute("call-1", params);
  return JSON.parse((result as { content: Array<{ text: string }> }).content[0].text) as Record<string, unknown>;
}

describe("call_say", () => {
  it("speaks on the live call through the line's say action", async () => {
    const d = deps();
    const answer = await say({ text: "One moment while I look that up." }, d);
    expect(d.runPhoneLineControl).toHaveBeenCalledWith({
      recipe: { ...recipe, headers: { authorization: "Bearer resolved" } },
      action: "say",
      vars: {
        callId: "vapi-call-1",
        controlUrl: "https://c.example.test/vapi-call-1/control",
        message: "One moment while I look that up.",
        role: "system",
      },
    });
    // Narrower than phone_line's: the provider's own response body does not
    // reach a public-facing agent.
    expect(answer).toEqual({ ok: true, endsCall: false });
    expect(JSON.stringify(answer)).not.toContain("provider");
  });

  it("says it and hangs up with say-and-end, never a say followed by an end", async () => {
    const d = deps();
    const answer = await say({ text: "Thanks for calling. Goodbye.", end: true }, d);
    expect(d.runPhoneLineControl).toHaveBeenCalledTimes(1);
    expect(d.runPhoneLineControl).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "say-and-end",
        vars: expect.objectContaining({ message: "Thanks for calling. Goodbye." }),
      }),
    );
    expect(answer).toEqual({ ok: true, endsCall: true });
  });

  it("takes end only when it is exactly true", async () => {
    const d = deps();
    await say({ text: "Still here." }, d);
    await say({ text: "Still here.", end: false }, d);
    for (const call of (d.runPhoneLineControl as ReturnType<typeof vi.fn>).mock.calls) {
      expect(call[0].action).toBe("say");
    }
  });

  it("refuses truthfully when no call is registered on this chat", async () => {
    await expect(say({ text: "Hello?" }, deps({ getVoiceSession: vi.fn(() => undefined) }))).rejects.toThrow(
      /No live telephone call on this chat/,
    );
    // A browser voice session on the same chat is not a telephone call either.
    const browser = { ...live, transport: "pipecat", metadata: undefined } as VoiceSessionRecord;
    await expect(say({ text: "Hello?" }, deps({ getVoiceSession: vi.fn(() => browser) }))).rejects.toThrow(
      /No live telephone call on this chat/,
    );
  });

  it("refuses when the line has no control recipe at all", async () => {
    const d = deps({ getPhoneLine: vi.fn(() => ({ ...line, control: undefined })) });
    await expect(say({ text: "Hello?" }, d)).rejects.toThrow(/has no control recipe/);
    expect(d.runPhoneLineControl).not.toHaveBeenCalled();
  });

  it("posts nothing when the recipe lacks the action, and says why", async () => {
    // The real control runner, so the pin is about what it does with a recipe
    // rather than about a double: a missing action must not reach the provider.
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchImpl);
    try {
      const sayOnly = { ...line, control: { ...recipe, actions: { say: sayTemplate } } };
      // No `runPhoneLineControl` override here: the real runner decides.
      const d: Partial<PhoneLineToolDependencies> = {
        loadConfig: (() => ({})) as unknown as PhoneLineToolDependencies["loadConfig"],
        getPhoneLine: vi.fn(() => sayOnly),
        getVoiceSession: vi.fn(() => live),
        resolveVaultRefsInHeaders: vi.fn(async (_lineId: string, headers?: Record<string, string>) => ({ ...headers })),
      };

      const refused = await say({ text: "Goodbye.", end: true }, d);
      expect(refused).toEqual({
        ok: false,
        endsCall: false,
        error: 'The line\'s control recipe has no "say-and-end" action.',
      });
      expect(fetchImpl).not.toHaveBeenCalled();

      // The control: the same fixture DOES post when the action is there, so
      // the "never called" above is the recipe's doing and not a dead fetch.
      const spoke = await say({ text: "Still here." }, d);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(spoke).toEqual({ ok: true, endsCall: false });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reports a provider refusal without ending anything", async () => {
    const d = deps({
      runPhoneLineControl: vi.fn(async () => ({ ok: false as const, error: 'The provider answered 409 to "say".' })),
    });
    expect(await say({ text: "Hello.", end: true }, d)).toEqual({
      ok: false,
      endsCall: false,
      error: 'The provider answered 409 to "say".',
    });
  });

  it("takes only text and end, and drives the run's own chat whatever it is given", async () => {
    expect(
      Object.keys((createCallSayTool(sandboxRun).parameters as { properties: Record<string, unknown> }).properties),
    ).toEqual(["text", "end"]);

    const d = deps();
    await say(
      {
        text: "Hello.",
        // Everything a prompt-injected caller might try. None of it is a
        // parameter, and none of it may move the call off this chat.
        line: "line_someone_else",
        sessionKey: "agent:main:main",
        session: "agent:main:main",
        chat: "agent:main:main",
        agentId: "main",
        controlAction: "end",
        action: "remove",
        confirm: true,
      },
      d,
    );
    expect(d.getVoiceSession).toHaveBeenCalledWith({ sessionKey: CHAT });
    expect(d.getPhoneLine).toHaveBeenCalledWith(line.lineId);
    expect(d.runPhoneLineControl).toHaveBeenCalledWith(expect.objectContaining({ action: "say" }));
  });

  it("needs text", async () => {
    await expect(say({ end: true })).rejects.toThrow(/text required/);
  });
});
