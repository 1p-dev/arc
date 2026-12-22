import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  __testing as consumerTesting,
  fireConsumer,
  listRegisteredCallbacks,
} from "../../flowdown/ingress/subscription-consumers.js";
import { listSubscriptions } from "../../flowdown/ingress/subscriptions.js";
import { listApiKeys, resolveApiKeyByToken } from "../../gateway/api-keys-store.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { closeVaultRuntimeForTests, setVaultRuntimeOptionsForTests } from "../../vault/runtime.js";
import { closePhoneLinesStore, getPhoneLine, listPhoneLines, setPhoneLinesDbPathForTests } from "./line-store.js";
import {
  checkPhoneLine,
  installPhoneLineWebhooks,
  NO_PUBLIC_URL_MESSAGE,
  PHONE_LINE_API_KEY_SCOPE,
  phoneLineWebhookCallbackId,
  registerPhoneLine,
  removePhoneLine,
  updatePhoneLine,
} from "./lines.js";
import { readPhoneLineSecret } from "./secrets.js";

let directory: string;
let previousPublicUrl: string | undefined;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "phone-lines-"));
  setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
  setPhoneLinesDbPathForTests(join(directory, "phone-lines.db"));
  setVaultRuntimeOptionsForTests({
    dbPath: join(directory, "vault.db"),
    keyProvider: new StaticVaultKeyProvider({
      activeKeyId: "lines-test-key",
      keys: { "lines-test-key": Buffer.alloc(32, 7) },
      protection: "memory",
    }),
  });
  consumerTesting.clear();
  previousPublicUrl = process.env.PLAYER_ONE_PUBLIC_URL;
  process.env.PLAYER_ONE_PUBLIC_URL = "https://tenant.example.test/";
});

afterEach(() => {
  if (previousPublicUrl === undefined) {
    delete process.env.PLAYER_ONE_PUBLIC_URL;
  } else {
    process.env.PLAYER_ONE_PUBLIC_URL = previousPublicUrl;
  }
  consumerTesting.clear();
  closeVaultRuntimeForTests();
  closePhoneLinesStore();
  setPhoneLinesDbPathForTests(null);
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

const vapiControl = {
  url: "{{controlUrl}}",
  actions: {
    say: { type: "say", content: "{{message}}" },
    "add-message": { type: "add-message" },
    end: { type: "end-call" },
  },
};

describe("registerPhoneLine", () => {
  it("mints the key and the webhook secret into the vault, stores the row, subscribes the webhook and arms its callback", async () => {
    const receipt = await registerPhoneLine({
      agentId: "main",
      projectId: "project-1",
      provider: "vapi",
      name: "front desk",
      numbers: ["+442079460000", " +442079460000 "],
      operatorNumbers: ["+447400123456"],
      control: vapiControl,
      flushToken: " <flush /> ",
    });
    const { line } = receipt;
    expect(line.lineId).toMatch(/^line_[0-9a-f]{12}$/);
    expect(line).toMatchObject({
      agentId: "main",
      name: "front desk",
      provider: "vapi",
      mode: "brain",
      numbers: ["+442079460000"],
      operatorNumbers: ["+447400123456"],
      control: vapiControl,
      flushToken: "<flush />",
      // The project the line was registered in is kept, so its calls' chats can be filed there.
      projectId: "project-1",
    });
    expect(receipt.modelUrl).toBe("https://tenant.example.test/v1");
    expect(receipt.webhookUrl).toBe(`https://tenant.example.test/webhooks/${line.lineId}`);

    // No field of the receipt carries a value: references and a masked prefix only.
    expect(receipt).not.toHaveProperty("token");
    expect(receipt.key.prefix).toBe(`${line.keyPrefix}…`);
    expect(receipt.key.commandRef).toBe(`vault:{${line.keyVaultItemId}}`);
    expect(receipt.webhookSecret.commandRef).toBe(`vault:{${line.webhookSecretVaultItemId}}`);
    const serialised = JSON.stringify(receipt);
    expect(serialised).not.toMatch(/ek_[A-Za-z0-9_-]{20,}/);

    // The vault holds the real key: read back through the line's integration
    // principal, it resolves to the api-keys row the provider will present.
    const token = await readPhoneLineSecret(line.lineId, line.keyVaultItemId);
    expect(token?.startsWith("ek_")).toBe(true);
    expect(serialised).not.toContain(token!);
    const key = resolveApiKeyByToken(token!);
    expect(key?.id).toBe(line.apiKeyId);
    expect(key?.scopes).toEqual([PHONE_LINE_API_KEY_SCOPE]);
    expect(key?.keyPrefix).toBe(line.keyPrefix);
    const webhookSecret = await readPhoneLineSecret(line.lineId, line.webhookSecretVaultItemId);
    expect(webhookSecret?.length).toBeGreaterThan(20);
    expect(serialised).not.toContain(webhookSecret!);
    // The row carries item ids, never a value.
    expect(JSON.stringify(getPhoneLine(line.lineId))).not.toContain(webhookSecret!);
    expect(line.legacyPlaintextSecret).toBe(false);

    expect(getPhoneLine(line.lineId)).toEqual(line);
    const rows = listSubscriptions({ eventType: "webhook.fired", enabledOnly: true });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      filter: { name: line.lineId },
      consumer: { kind: "callback", id: phoneLineWebhookCallbackId(line.lineId) },
      ownerTag: `phone-line:${line.lineId}`,
    });
    expect(listRegisteredCallbacks()).toEqual([phoneLineWebhookCallbackId(line.lineId)]);
  });

  it("stores every number as E.164, whichever form it was typed in, and refuses one without its country code", async () => {
    // Operator steer, 2026-09-04: "0044 20 79460123" never matched the provider's
    // "+442079460123", and with operator numbers granting the chat's authority
    // a form that cannot match silently downgrades the operator.
    const receipt = await registerPhoneLine({
      agentId: "main",
      projectId: "project-1",
      provider: "vapi",
      numbers: ["0044 20 79460123", "+44 20 7946 0123"],
      operatorNumbers: ["(+44) 7400-123456", "0044 7400 123456", "+447400123457"],
    });
    expect(receipt.line.numbers).toEqual(["+442079460123"]);
    expect(receipt.line.operatorNumbers).toEqual(["+447400123456", "+447400123457"]);
    expect(getPhoneLine(receipt.line.lineId)?.operatorNumbers).toEqual(["+447400123456", "+447400123457"]);
    expect(updatePhoneLine({ lineId: receipt.line.lineId, numbers: ["+44 20 7946 0123"] }).changed).toEqual([]);

    await expect(
      registerPhoneLine({
        agentId: "main",
        projectId: "project-1",
        provider: "vapi",
        operatorNumbers: ["02079460123"],
      }),
    ).rejects.toThrow(/operatorNumbers: "02079460123" is not a telephone number in international form/);
    expect(() => updatePhoneLine({ lineId: receipt.line.lineId, numbers: ["07400 123456"] })).toThrow(
      /numbers: "07400 123456" is not a telephone number/,
    );
    expect(getPhoneLine(receipt.line.lineId)?.numbers).toEqual(["+442079460123"]);
    // The refused registration minted nothing.
    expect(listApiKeys()).toHaveLength(1);
  });

  it("stores the caller-chat policy and the number bindings, normalised and checked, and refuses what is not this agent's", async () => {
    const receipt = await registerPhoneLine({
      agentId: "main",
      projectId: "project-1",
      provider: "vapi",
      callerChats: "per-call",
      bindings: [
        { number: "0044 20 79460123", chat: "main" },
        { number: "+44 7400 123999", chat: "agent:main:aa:project-x" },
        { number: "+447400123998", chat: "per-call" },
      ],
    });
    expect(receipt.line.callerChats).toBe("per-call");
    expect(receipt.line.bindings).toEqual([
      { number: "+442079460123", chat: "main" },
      { number: "+447400123999", chat: "agent:main:aa:project-x" },
      { number: "+447400123998", chat: "per-call" },
    ]);
    expect(getPhoneLine(receipt.line.lineId)).toEqual(receipt.line);

    // update replaces the list, and clears it with an empty one; the policy can go back to the default.
    const replaced = updatePhoneLine({
      lineId: receipt.line.lineId,
      bindings: [{ number: "+442079460123", chat: "per-call" }],
      callerChats: null,
    });
    expect(replaced.changed).toEqual(["callerChats", "bindings"]);
    expect(replaced.line.callerChats).toBeUndefined();
    expect(replaced.line.bindings).toEqual([{ number: "+442079460123", chat: "per-call" }]);
    expect(updatePhoneLine({ lineId: receipt.line.lineId, bindings: [] }).line.bindings).toBeUndefined();

    const refused = (input: Record<string, unknown>) =>
      registerPhoneLine({ agentId: "main", projectId: "project-1", provider: "vapi", ...input });
    await expect(refused({ callerChats: "shared" })).rejects.toThrow(/callerChats must be one of per-caller, per-call/);
    await expect(refused({ bindings: [{ number: "+442079460123", chat: "agent:support:main" }] })).rejects.toThrow(
      /not one of agent "main"'s chats/,
    );
    await expect(refused({ bindings: [{ number: "+442079460123", chat: "somewhere" }] })).rejects.toThrow(
      /not one of agent "main"'s chats/,
    );
    await expect(refused({ bindings: [{ number: "02079460123", chat: "main" }] })).rejects.toThrow(
      /bindings: "02079460123" is not a telephone number/,
    );
    await expect(
      refused({
        bindings: [
          { number: "+442079460123", chat: "main" },
          { number: "0044 20 79460123", chat: "per-call" },
        ],
      }),
    ).rejects.toThrow(/bound twice/);
    await expect(refused({ bindings: "main" })).rejects.toThrow(/bindings must be a list/);
    expect(listApiKeys()).toHaveLength(1);
  });

  it("keeps provider an open string and defaults mode to brain, refusing any other mode", async () => {
    const receipt = await registerPhoneLine({ agentId: "main", projectId: "project-1", provider: "some-carrier" });
    expect(receipt.line.provider).toBe("some-carrier");
    expect(receipt.line.mode).toBe("brain");
    expect(
      (await registerPhoneLine({ agentId: "main", projectId: "project-1", provider: "vapi", mode: "consult" })).line
        .mode,
    ).toBe("consult");
    await expect(
      registerPhoneLine({ agentId: "main", projectId: "project-1", provider: "vapi", mode: "sideways" }),
    ).rejects.toThrow(/mode must be one of/);
  });

  it("refuses a malformed recipe, a blank provider, a missing agent and a missing project without minting a key", async () => {
    await expect(
      registerPhoneLine({ agentId: "main", projectId: "project-1", provider: "vapi", control: { actions: {} } }),
    ).rejects.toThrow(/control must be/);
    await expect(registerPhoneLine({ agentId: "main", projectId: "project-1", provider: "  " })).rejects.toThrow(
      /provider is required/,
    );
    await expect(registerPhoneLine({ agentId: " ", projectId: "project-1", provider: "vapi" })).rejects.toThrow(
      /agentId is required/,
    );
    await expect(registerPhoneLine({ agentId: "main", projectId: " ", provider: "vapi" })).rejects.toThrow(
      /needs an active project/,
    );
    await expect(
      registerPhoneLine({ agentId: "main", projectId: "project-1", provider: "vapi", flushToken: 42 }),
    ).rejects.toThrow(/flushToken must be/);
    await expect(
      registerPhoneLine({ agentId: "main", projectId: "project-1", provider: "vapi", flushToken: "x".repeat(65) }),
    ).rejects.toThrow(/flushToken must be/);
    expect(listApiKeys()).toHaveLength(0);
    expect(listPhoneLines()).toHaveLength(0);
  });

  it("fails closed without a public URL, before anything is written", async () => {
    delete process.env.PLAYER_ONE_PUBLIC_URL;
    await expect(registerPhoneLine({ agentId: "main", projectId: "project-1", provider: "vapi" })).rejects.toThrow(
      NO_PUBLIC_URL_MESSAGE,
    );
    expect(listApiKeys()).toHaveLength(0);
    expect(listPhoneLines()).toHaveLength(0);
    expect(listSubscriptions({ eventType: "webhook.fired" })).toHaveLength(0);
  });

  it("fires the armed callback for the line's webhook name", async () => {
    const { line } = await registerPhoneLine({ agentId: "main", projectId: "project-1", provider: "vapi" });
    const result = await fireConsumer(
      null,
      { kind: "callback", id: phoneLineWebhookCallbackId(line.lineId) },
      {
        reason: "webhook_received",
        trigger: { kind: "webhook", name: line.lineId },
        payload: { webhook: { name: line.lineId, headers: {}, bodyParsed: { message: { type: "status-update" } } } },
      },
    );
    expect(result).toEqual({ ok: true });
  });
});

describe("removePhoneLine", () => {
  it("revokes the key, drops the subscription and the callback, and deletes the row", async () => {
    const receipt = await registerPhoneLine({ agentId: "main", projectId: "project-1", provider: "vapi" });
    const { lineId } = receipt.line;
    const token = await readPhoneLineSecret(lineId, receipt.line.keyVaultItemId);
    expect(await removePhoneLine(lineId)).toEqual({ removed: true, line: receipt.line });
    expect(resolveApiKeyByToken(token!)).toBeNull();
    // The items went with the line.
    expect(await readPhoneLineSecret(lineId, receipt.line.keyVaultItemId)).toBeUndefined();
    expect(listSubscriptions({ eventType: "webhook.fired" })).toHaveLength(0);
    expect(listRegisteredCallbacks()).toEqual([]);
    expect(getPhoneLine(lineId)).toBeUndefined();
    expect(await removePhoneLine(lineId)).toEqual({ removed: false });
  });
});

describe("installPhoneLineWebhooks", () => {
  it("re-arms one callback per registered line after the in-memory registry is lost", async () => {
    const a = await registerPhoneLine({ agentId: "main", projectId: "project-1", provider: "vapi" });
    const b = await registerPhoneLine({ agentId: "support", projectId: "project-1", provider: "vapi" });
    consumerTesting.clear();
    expect(listRegisteredCallbacks()).toEqual([]);
    expect(installPhoneLineWebhooks()).toBe(2);
    expect(new Set(listRegisteredCallbacks())).toEqual(
      new Set([phoneLineWebhookCallbackId(a.line.lineId), phoneLineWebhookCallbackId(b.line.lineId)]),
    );
  });
});

describe("checkPhoneLine", () => {
  it("passes a freshly registered line with a full recipe, and names what is missing otherwise", async () => {
    const full = await registerPhoneLine({
      agentId: "main",
      projectId: "project-1",
      provider: "vapi",
      control: vapiControl,
    });
    expect(checkPhoneLine(full.line)).toMatchObject({ ok: true });
    expect(checkPhoneLine(full.line).checks.map((check) => check.check)).toEqual([
      "public URL",
      "secrets in vault",
      "line key",
      "webhook subscription",
      "webhook callback",
      "control recipe",
    ]);

    const bare = await registerPhoneLine({ agentId: "support", projectId: "project-1", provider: "vapi" });
    consumerTesting.clear();
    await removePhoneLine(full.line.lineId);
    const result = checkPhoneLine(bare.line);
    expect(result.ok).toBe(false);
    const byName = Object.fromEntries(result.checks.map((check) => [check.check, check]));
    expect(byName["webhook callback"]?.ok).toBe(false);
    expect(byName["control recipe"]?.ok).toBe(false);
    expect(byName["control recipe"]?.detail).toContain("no recipe stored");

    delete process.env.PLAYER_ONE_PUBLIC_URL;
    expect(checkPhoneLine(bare.line).checks[0]).toEqual({
      check: "public URL",
      ok: false,
      detail: NO_PUBLIC_URL_MESSAGE,
    });
  });
});

describe("updatePhoneLine", () => {
  it("changes each setting in place, validated as register validates it, and touches neither the key nor the webhook", async () => {
    const receipt = await registerPhoneLine({
      agentId: "main",
      projectId: "project-1",
      provider: "vapi",
      numbers: ["+442079460000"],
      control: vapiControl,
    });
    const before = receipt.line;
    const keysBefore = listApiKeys();
    const newControl = { ...vapiControl, headers: { "x-k": "v" } };
    const result = updatePhoneLine({
      lineId: before.lineId,
      name: " desk ",
      mode: "brain",
      numbers: ["+442079460001", " +442079460001 "],
      operatorNumbers: ["+447400123457"],
      control: newControl,
      flushToken: " <flush /> ",
    });
    // mode was already brain, so it is not reported as changed.
    expect(result.changed).toEqual(["name", "numbers", "operatorNumbers", "control", "flushToken"]);
    expect(result.line).toMatchObject({
      lineId: before.lineId,
      agentId: "main",
      provider: "vapi",
      mode: "brain",
      name: "desk",
      numbers: ["+442079460001"],
      operatorNumbers: ["+447400123457"],
      control: newControl,
      flushToken: "<flush />",
      apiKeyId: before.apiKeyId,
      keyPrefix: before.keyPrefix,
      keyVaultItemId: before.keyVaultItemId,
      webhookSecretVaultItemId: before.webhookSecretVaultItemId,
      createdAt: before.createdAt,
    });
    expect(result.line.updatedAt).toBeGreaterThanOrEqual(before.updatedAt);
    expect(getPhoneLine(before.lineId)).toEqual(result.line);

    // The same values again change nothing; mode alone can change too.
    expect(updatePhoneLine({ lineId: before.lineId, flushToken: "<flush />", name: "desk" }).changed).toEqual([]);
    expect(updatePhoneLine({ lineId: before.lineId, mode: "consult" }).changed).toEqual(["mode"]);
    expect(getPhoneLine(before.lineId)?.mode).toBe("consult");

    // null clears the name, the recipe and the token.
    const cleared = updatePhoneLine({ lineId: before.lineId, name: null, control: null, flushToken: null });
    expect(cleared.changed).toEqual(["name", "control", "flushToken"]);
    expect(cleared.line).not.toHaveProperty("name");
    expect(cleared.line).not.toHaveProperty("control");
    expect(cleared.line).not.toHaveProperty("flushToken");
    expect(getPhoneLine(before.lineId)).toEqual(cleared.line);

    // Nothing minted, nothing revoked, nothing re-armed: the provider's key still resolves to the same row.
    expect(listApiKeys()).toEqual(keysBefore);
    const token = await readPhoneLineSecret(before.lineId, before.keyVaultItemId);
    expect(resolveApiKeyByToken(token!)?.id).toBe(before.apiKeyId);
    expect(listSubscriptions({ eventType: "webhook.fired", enabledOnly: true })).toHaveLength(1);
    expect(listRegisteredCallbacks()).toEqual([phoneLineWebhookCallbackId(before.lineId)]);
  });

  it("refuses a bad mode, recipe, token, name or number set, and an unknown line, leaving the row as it was", async () => {
    const { line } = await registerPhoneLine({ agentId: "main", projectId: "project-1", provider: "vapi" });
    expect(() => updatePhoneLine({ lineId: line.lineId, mode: "loud" })).toThrow(/mode must be/);
    expect(() => updatePhoneLine({ lineId: line.lineId, control: { actions: {} } })).toThrow(/control must be/);
    expect(() => updatePhoneLine({ lineId: line.lineId, flushToken: 7 })).toThrow(/flushToken must be/);
    expect(() => updatePhoneLine({ lineId: line.lineId, name: 7 })).toThrow(/name must be/);
    expect(() => updatePhoneLine({ lineId: line.lineId, numbers: "not a list" })).toThrow(/numbers/);
    expect(() => updatePhoneLine({ lineId: "line_missing", name: "x" })).toThrow(/No phone line "line_missing"/);
    expect(getPhoneLine(line.lineId)).toEqual(line);
  });
});
