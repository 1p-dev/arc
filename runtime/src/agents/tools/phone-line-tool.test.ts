import { describe, expect, it, vi } from "vitest";
import type { VoiceSessionRecord } from "../../voice/sessions.js";
import type { PhoneLineRecord } from "../../voice/telephony/line-store.js";
import type { PhoneLineUpdatableField } from "../../voice/telephony/lines.js";
import { createPhoneLineTool, type PhoneLineToolDependencies } from "./phone-line-tool.js";

const line: PhoneLineRecord = {
  lineId: "line_aaaaaaaaaaaa",
  agentId: "main",
  name: "front desk",
  provider: "vapi",
  mode: "brain",
  numbers: ["+442079460000"],
  operatorNumbers: ["+447700900000"],
  control: {
    url: "{{controlUrl}}",
    actions: { say: { type: "say", content: "{{message}}" }, end: { type: "end-call" } },
  },
  apiKeyId: "ak_1",
  keyPrefix: "ek_abcdefghi",
  keyVaultItemId: "item-key",
  webhookSecretVaultItemId: "item-secret",
  legacyPlaintextSecret: false,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
};

function deps(overrides: Partial<PhoneLineToolDependencies> = {}): PhoneLineToolDependencies {
  return {
    loadConfig: (() => ({})) as unknown as PhoneLineToolDependencies["loadConfig"],
    listPhoneLines: vi.fn(() => [line]),
    getPhoneLine: vi.fn((lineId: string) => (lineId === line.lineId ? line : undefined)),
    registerPhoneLine: vi.fn(async () => ({
      line,
      modelUrl: "https://t.example.test/v1",
      webhookUrl: `https://t.example.test/webhooks/${line.lineId}`,
      key: {
        ref: { source: "vault" as const, provider: "player-one" as const, id: "item-key" },
        commandRef: "vault:{item-key}",
        name: `phone-line-${line.lineId}-key`,
        prefix: "ek_abcdefghi…",
      },
      webhookSecret: {
        ref: { source: "vault" as const, provider: "player-one" as const, id: "item-secret" },
        commandRef: "vault:{item-secret}",
        name: `phone-line-${line.lineId}-webhook-secret`,
      },
    })),
    removePhoneLine: vi.fn(async () => ({ removed: true, line })),
    updatePhoneLine: vi.fn(() => ({ line, changed: [] as PhoneLineUpdatableField[] })),
    resolveVaultRefsInHeaders: vi.fn(async (_lineId: string, headers?: Record<string, string>) => ({
      ...headers,
      resolved: "yes",
    })),
    resolveActiveProjectId: vi.fn(() => "project-1"),
    checkPhoneLine: vi.fn(() => ({ ok: true, checks: [] })),
    phoneLineUrls: vi.fn(() => ({
      modelUrl: "https://t.example.test/v1",
      webhookUrl: `https://t.example.test/webhooks/${line.lineId}`,
    })),
    hasActiveVoiceCall: vi.fn(() => false),
    getVoiceSession: vi.fn(() => undefined),
    startVoiceSession: vi.fn(
      (input) =>
        ({
          agentId: input.agentId ?? "main",
          callId: input.callId ?? "x",
          instanceId: "inst",
          sessionKey: input.sessionKey ?? "",
          transport: input.transport ?? "pipecat",
          startedAt: "",
          updatedAt: "",
          metadata: input.metadata,
        }) as VoiceSessionRecord,
    ),
    armVoiceSessionPreparationLease: vi.fn(),
    runPhoneLineControl: vi.fn(async () => ({ ok: true as const, status: 200, response: "ok" })),
    insertCall: vi.fn(),
    ...overrides,
  };
}

async function run(
  tool: ReturnType<typeof createPhoneLineTool>,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const result = await tool.execute("call-1", params);
  return JSON.parse((result as { content: Array<{ text: string }> }).content[0].text) as Record<string, unknown>;
}

const owner = { agentId: "main", sessionKey: "agent:main:main", senderIsOwner: true };
const caller = { agentId: "main", sessionKey: "agent:main:main", senderIsOwner: false };

describe("phone_line list", () => {
  it("describes lines without their secrets and points an agent with none to the skill", async () => {
    const d = deps();
    const shown = await run(createPhoneLineTool(owner, d), { action: "list" });
    const [first] = shown.lines as Array<Record<string, unknown>>;
    expect(first).toMatchObject({
      lineId: line.lineId,
      agentId: "main",
      provider: "vapi",
      mode: "brain",
      numbers: ["+442079460000"],
      keyPrefix: "ek_abcdefghi…",
      status: "ready",
      keyRef: "vault:{item-key}",
      webhookSecretRef: "vault:{item-secret}",
      controlActions: ["say", "end"],
      modelUrl: "https://t.example.test/v1",
    });
    expect(first).not.toHaveProperty("webhookSecret");
    expect(first).not.toHaveProperty("apiKeyId");
    const legacy = deps({ listPhoneLines: vi.fn(() => [{ ...line, legacyPlaintextSecret: true }]) });
    const [row] = (await run(createPhoneLineTool(owner, legacy), { action: "list" })).lines as Array<
      Record<string, unknown>
    >;
    expect(row).toMatchObject({ status: "re-register" });
    expect(String(row.reason)).toContain("Remove the line and register it again");
    expect(shown).not.toHaveProperty("note");

    const none = await run(createPhoneLineTool({ ...owner, agentId: "support" }, d), { action: "list" });
    expect(String(none.note)).toContain('No phone line is registered for agent "support"');
    expect(String(none.note)).toContain("phone-lines");
  });
});

describe("phone_line register and remove", () => {
  it("refuses a non-owner sender before touching anything", async () => {
    const d = deps();
    await expect(run(createPhoneLineTool(caller, d), { action: "register", provider: "vapi" })).rejects.toThrow(
      /restricted to the operator/,
    );
    await expect(run(createPhoneLineTool(caller, d), { action: "remove", confirm: true })).rejects.toThrow(
      /restricted to the operator/,
    );
    expect(d.registerPhoneLine).not.toHaveBeenCalled();
    expect(d.removePhoneLine).not.toHaveBeenCalled();
  });

  it("registers for the calling agent in the chat's project and returns references, never a value", async () => {
    const d = deps();
    const receipt = await run(createPhoneLineTool(owner, d), {
      action: "register",
      provider: "vapi",
      numbers: ["+442079460000"],
      operatorNumbers: ["+447700900000"],
      control: line.control,
      flushToken: "<flush />",
    });
    expect(d.registerPhoneLine).toHaveBeenCalledWith({
      agentId: "main",
      projectId: "project-1",
      provider: "vapi",
      mode: undefined,
      name: undefined,
      numbers: ["+442079460000"],
      operatorNumbers: ["+447700900000"],
      control: line.control,
      flushToken: "<flush />",
    });
    expect(receipt).toMatchObject({
      modelUrl: "https://t.example.test/v1",
      webhookUrl: `https://t.example.test/webhooks/${line.lineId}`,
      key: { commandRef: "vault:{item-key}", prefix: "ek_abcdefghi…" },
      webhookSecret: { commandRef: "vault:{item-secret}" },
    });
    expect(receipt).not.toHaveProperty("shownOnce");
    const serialised = JSON.stringify(receipt);
    expect(serialised).not.toMatch(/ek_[A-Za-z0-9_-]{20,}/);
    expect(serialised).not.toContain("shh");
    expect(String(receipt.next)).toContain("player-one-vault env LINE_KEY='vault:{item-key}'");
    expect(String(receipt.next)).toContain("Never printf, echo or paste a secret");
  });

  it("refuses to register without an active project to own the secrets", async () => {
    const d = deps({ resolveActiveProjectId: vi.fn(() => undefined) });
    await expect(run(createPhoneLineTool(owner, d), { action: "register", provider: "vapi" })).rejects.toThrow(
      /needs an active project/,
    );
    expect(d.registerPhoneLine).not.toHaveBeenCalled();
  });

  it("needs a provider, and remove needs confirm=true", async () => {
    const d = deps();
    await expect(run(createPhoneLineTool(owner, d), { action: "register" })).rejects.toThrow(/register needs provider/);
    await expect(run(createPhoneLineTool(owner, d), { action: "remove" })).rejects.toThrow(/confirm=true/);
    expect(d.removePhoneLine).not.toHaveBeenCalled();
    expect(await run(createPhoneLineTool(owner, d), { action: "remove", confirm: true })).toEqual({
      removed: true,
      lineId: line.lineId,
    });
  });
});

describe("phone_line line resolution", () => {
  it("uses the agent's only line, insists on `line` when there are several, and refuses another agent's line", async () => {
    const other = { ...line, lineId: "line_bbbbbbbbbbbb", agentId: "support" };
    const d = deps({
      listPhoneLines: vi.fn((filter?: { agentId?: string }) =>
        [line, { ...line, lineId: "line_cccccccccccc" }, other].filter(
          (row) => !filter?.agentId || row.agentId === filter.agentId,
        ),
      ),
      getPhoneLine: vi.fn((lineId: string) => [line, other].find((row) => row.lineId === lineId)),
    });
    await expect(run(createPhoneLineTool(owner, d), { action: "test" })).rejects.toThrow(/has 2 lines/);
    await expect(run(createPhoneLineTool(owner, d), { action: "test", line: other.lineId })).rejects.toThrow(
      /belongs to agent "support"/,
    );
    await expect(run(createPhoneLineTool(owner, d), { action: "test", line: "line_missing" })).rejects.toThrow(
      /No phone line "line_missing"/,
    );
    expect(await run(createPhoneLineTool(owner, d), { action: "test", line: line.lineId })).toMatchObject({
      lineId: line.lineId,
      ok: true,
    });
    const none = deps({ listPhoneLines: vi.fn(() => []) });
    await expect(run(createPhoneLineTool(owner, none), { action: "test" })).rejects.toThrow(
      /No phone line is registered/,
    );
  });
});

describe("phone_line prepare", () => {
  it("registers a telephony session on this chat with the token as its call id, arms the three-minute lease", async () => {
    const d = deps();
    const result = await run(createPhoneLineTool(caller, d), { action: "prepare" });
    const token = String(result.callToken);
    expect(token).toMatch(/^ct_[A-Za-z0-9_-]{20,}$/);
    expect(result).toMatchObject({ lineId: line.lineId, metadataKey: "callToken", expiresInSeconds: 180 });
    expect(String(result.note)).toContain("Never put a session key");
    expect(d.startVoiceSession).toHaveBeenCalledWith({
      agentId: "main",
      sessionKey: "agent:main:main",
      callId: token,
      transport: "telephony",
      metadata: { lineId: line.lineId, direction: "outbound", from: "+442079460000", provider: "vapi" },
    });
    const [session, delay] = (d.armVoiceSessionPreparationLease as ReturnType<typeof vi.fn>).mock.calls[0] as [
      VoiceSessionRecord,
      number,
    ];
    expect(session.callId).toBe(token);
    expect(delay).toBe(180_000);
    expect(d.insertCall).toHaveBeenCalledWith(
      expect.objectContaining({
        callToken: token,
        lineId: line.lineId,
        sessionKey: "agent:main:main",
        transport: "telephony",
        direction: "outbound",
        from: "+442079460000",
      }),
    );
  });

  it("marks a call prepared from the owner's chat as PIN-eligible without granting ownerAuthority upfront, and leaves a caller's unprivileged", async () => {
    const asOwner = deps();
    await run(createPhoneLineTool(owner, asOwner), { action: "prepare" });
    const ownerMetadata = (asOwner.startVoiceSession as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]?.metadata as
      | Record<string, unknown>
      | undefined;
    expect(ownerMetadata).toBeDefined();
    expect(ownerMetadata?.ownerNumber).toBe(true);
    expect(ownerMetadata).not.toHaveProperty("ownerAuthority");

    const asCaller = deps();
    await run(createPhoneLineTool(caller, asCaller), { action: "prepare" });
    const metadata = (asCaller.startVoiceSession as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]?.metadata as
      | Record<string, unknown>
      | undefined;
    expect(metadata).toBeDefined();
    expect(metadata).not.toHaveProperty("ownerAuthority");
    expect(metadata).not.toHaveProperty("ownerNumber");
  });

  it("still prepares when the durable copy cannot be written", async () => {
    const d = deps({
      insertCall: vi.fn(() => {
        throw new Error("phone line store unavailable");
      }),
    });
    const result = await run(createPhoneLineTool(caller, d), { action: "prepare" });
    expect(String(result.callToken)).toMatch(/^ct_/);
    expect(d.startVoiceSession).toHaveBeenCalled();
  });

  it("refuses when a call is already live on this chat, and needs a chat at all", async () => {
    const d = deps({
      hasActiveVoiceCall: vi.fn(() => true),
      getVoiceSession: vi.fn(() => ({ transport: "pipecat" }) as VoiceSessionRecord),
    });
    await expect(run(createPhoneLineTool(caller, d), { action: "prepare" })).rejects.toThrow(
      /already registered on this chat \(transport pipecat\)/,
    );
    expect(d.startVoiceSession).not.toHaveBeenCalled();
    await expect(run(createPhoneLineTool({ agentId: "main" }, deps()), { action: "prepare" })).rejects.toThrow(
      /need a current chat/,
    );
  });
});

describe("phone_line control", () => {
  const live = {
    agentId: "main",
    callId: "vapi-call-1",
    instanceId: "inst",
    sessionKey: "agent:main:main",
    transport: "telephony",
    startedAt: "",
    updatedAt: "",
    metadata: {
      lineId: line.lineId,
      direction: "inbound",
      from: "+447700900000",
      provider: "vapi",
      controlUrl: "https://c.example.test/vapi-call-1/control",
    },
  } as VoiceSessionRecord;

  it("drives the live call on this chat through its line's recipe", async () => {
    const d = deps({ getVoiceSession: vi.fn(() => live) });
    const result = await run(createPhoneLineTool(caller, d), {
      action: "control",
      controlAction: "say",
      message: "Hold on.",
    });
    expect(d.runPhoneLineControl).toHaveBeenCalledWith({
      recipe: { ...line.control, headers: { resolved: "yes" } },
      action: "say",
      vars: { callId: "vapi-call-1", controlUrl: live.metadata!.controlUrl, message: "Hold on.", role: "system" },
    });
    expect(result).toMatchObject({ lineId: line.lineId, callId: "vapi-call-1", action: "say", ok: true, status: 200 });
  });

  it("says when there is no live telephone call, no recipe, or no such action", async () => {
    await expect(run(createPhoneLineTool(caller, deps()), { action: "control", controlAction: "end" })).rejects.toThrow(
      /No live telephone call on this chat/,
    );
    const browser = { ...live, transport: "pipecat", metadata: undefined } as VoiceSessionRecord;
    await expect(
      run(createPhoneLineTool(caller, deps({ getVoiceSession: vi.fn(() => browser) })), {
        action: "control",
        controlAction: "end",
      }),
    ).rejects.toThrow(/No live telephone call/);
    const noRecipe = deps({
      getVoiceSession: vi.fn(() => live),
      getPhoneLine: vi.fn(() => ({ ...line, control: undefined })),
    });
    await expect(
      run(createPhoneLineTool(caller, noRecipe), { action: "control", controlAction: "end" }),
    ).rejects.toThrow(/has no control recipe/);
    await expect(
      run(createPhoneLineTool(caller, deps({ getVoiceSession: vi.fn(() => live) })), {
        action: "control",
        controlAction: "mute",
      }),
    ).rejects.toThrow(/controlAction: one of say, add-message, end/);
  });
});

describe("phone_line update", () => {
  it("changes the line's settings in place for the owner and says what cannot change, without the secrets", async () => {
    const updated: PhoneLineRecord = { ...line, name: "desk", flushToken: "<flush />" };
    const d = deps({
      updatePhoneLine: vi.fn(() => ({ line: updated, changed: ["name", "flushToken"] as PhoneLineUpdatableField[] })),
    });
    const receipt = await run(createPhoneLineTool(owner, d), {
      action: "update",
      name: "desk",
      mode: "brain",
      numbers: ["+442079460000"],
      operatorNumbers: ["+447700900000"],
      control: line.control,
      flushToken: "<flush />",
    });
    expect(d.updatePhoneLine).toHaveBeenCalledWith({
      lineId: line.lineId,
      name: "desk",
      mode: "brain",
      numbers: ["+442079460000"],
      operatorNumbers: ["+447700900000"],
      control: line.control,
      flushToken: "<flush />",
    });
    expect(receipt).toMatchObject({
      line: { lineId: line.lineId, name: "desk", flushToken: "<flush />", keyPrefix: "ek_abcdefghi…" },
      modelUrl: "https://t.example.test/v1",
      webhookUrl: `https://t.example.test/webhooks/${line.lineId}`,
      changed: ["name", "flushToken"],
    });
    expect(String(receipt.fixed)).toContain("lineId, agentId, provider, key, webhookSecret cannot be updated");
    expect(receipt).not.toHaveProperty("key");
    expect(receipt).not.toHaveProperty("webhookSecret");
    expect(JSON.stringify(receipt)).not.toMatch(/ek_[A-Za-z0-9_-]{20,}/);
  });

  it("clears the name and the token with an empty string, needs a field, and is the operator's alone", async () => {
    const d = deps();
    await run(createPhoneLineTool(owner, d), { action: "update", name: "", flushToken: "" });
    expect(d.updatePhoneLine).toHaveBeenCalledWith({ lineId: line.lineId, name: null, flushToken: null });
    await expect(run(createPhoneLineTool(owner, d), { action: "update" })).rejects.toThrow(
      /update needs at least one of name, mode, numbers, operatorNumbers, control, flushToken/,
    );
    await expect(run(createPhoneLineTool(caller, d), { action: "update", name: "x" })).rejects.toThrow(
      /restricted to the operator/,
    );
    expect(d.updatePhoneLine).toHaveBeenCalledTimes(1);
  });
});

describe("phone_line caller chats and bindings", () => {
  it("passes the policy and the bindings through register and update, and shows them on the line", async () => {
    const d = deps();
    const bindings = [{ number: "+442079460123", chat: "main" }];
    await run(createPhoneLineTool(owner, d), {
      action: "register",
      provider: "vapi",
      callerChats: "per-call",
      bindings,
    });
    expect(d.registerPhoneLine).toHaveBeenCalledWith(expect.objectContaining({ callerChats: "per-call", bindings }));
    await run(createPhoneLineTool(owner, d), { action: "update", callerChats: "per-caller", bindings: [] });
    expect(d.updatePhoneLine).toHaveBeenCalledWith({ lineId: line.lineId, callerChats: "per-caller", bindings: [] });

    const shown = await run(createPhoneLineTool(owner, d), { action: "list" });
    const [row] = shown.lines as Array<Record<string, unknown>>;
    // The fixture line carries neither, so the defaults show.
    expect(row).toMatchObject({ callerChats: "per-caller", bindings: [] });
    const bound = deps({ listPhoneLines: vi.fn(() => [{ ...line, callerChats: "per-call" as const, bindings }]) });
    const [boundRow] = (await run(createPhoneLineTool(owner, bound), { action: "list" })).lines as Array<
      Record<string, unknown>
    >;
    expect(boundRow).toMatchObject({ callerChats: "per-call", bindings });
  });
});
