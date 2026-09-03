import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../easy-db/orchestration-store.js";
import {
  __testing as consumerTesting,
  fireConsumer,
  listRegisteredCallbacks,
} from "../../flowdown/ingress/subscription-consumers.js";
import { listSubscriptions } from "../../flowdown/ingress/subscriptions.js";
import { listApiKeys, resolveApiKeyByToken } from "../../gateway/api-keys-store.js";
import { closePhoneLinesStore, getPhoneLine, listPhoneLines, setPhoneLinesDbPathForTests } from "./line-store.js";
import {
  checkPhoneLine,
  installPhoneLineWebhooks,
  NO_PUBLIC_URL_MESSAGE,
  PHONE_LINE_API_KEY_SCOPE,
  phoneLineWebhookCallbackId,
  registerPhoneLine,
  removePhoneLine,
} from "./lines.js";

let directory: string;
let previousPublicUrl: string | undefined;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "phone-lines-"));
  setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
  setPhoneLinesDbPathForTests(join(directory, "phone-lines.db"));
  consumerTesting.clear();
  previousPublicUrl = process.env.EASY_PUBLIC_URL;
  process.env.EASY_PUBLIC_URL = "https://tenant.example.test/";
});

afterEach(() => {
  if (previousPublicUrl === undefined) {
    delete process.env.EASY_PUBLIC_URL;
  } else {
    process.env.EASY_PUBLIC_URL = previousPublicUrl;
  }
  consumerTesting.clear();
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
  it("mints a phone-line key, stores the row, subscribes the webhook and arms its callback", () => {
    const receipt = registerPhoneLine({
      agentId: "main",
      provider: "vapi",
      name: "front desk",
      numbers: ["+442079460000", " +442079460000 "],
      operatorNumbers: ["+447700900000"],
      control: vapiControl,
    });
    const { line } = receipt;
    expect(line.lineId).toMatch(/^line_[0-9a-f]{12}$/);
    expect(line).toMatchObject({
      agentId: "main",
      name: "front desk",
      provider: "vapi",
      mode: "brain",
      numbers: ["+442079460000"],
      operatorNumbers: ["+447700900000"],
      control: vapiControl,
    });
    expect(receipt.modelUrl).toBe("https://tenant.example.test/v1");
    expect(receipt.webhookUrl).toBe(`https://tenant.example.test/webhooks/${line.lineId}`);
    expect(receipt.webhookSecret).toBe(line.webhookSecret);
    expect(receipt.webhookSecret.length).toBeGreaterThan(20);

    // The key: ek_, scoped phone-line only, hash row owned by the api-keys store.
    expect(receipt.token.startsWith("ek_")).toBe(true);
    const key = resolveApiKeyByToken(receipt.token);
    expect(key?.id).toBe(line.apiKeyId);
    expect(key?.scopes).toEqual([PHONE_LINE_API_KEY_SCOPE]);
    expect(key?.keyPrefix).toBe(line.keyPrefix);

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

  it("keeps provider an open string and defaults mode to brain, refusing any other mode", () => {
    const receipt = registerPhoneLine({ agentId: "main", provider: "some-carrier" });
    expect(receipt.line.provider).toBe("some-carrier");
    expect(receipt.line.mode).toBe("brain");
    expect(registerPhoneLine({ agentId: "main", provider: "vapi", mode: "consult" }).line.mode).toBe("consult");
    expect(() => registerPhoneLine({ agentId: "main", provider: "vapi", mode: "sideways" })).toThrow(
      /mode must be one of/,
    );
  });

  it("refuses a malformed recipe, a blank provider and a missing agent without minting a key", () => {
    expect(() => registerPhoneLine({ agentId: "main", provider: "vapi", control: { actions: {} } })).toThrow(
      /control must be/,
    );
    expect(() => registerPhoneLine({ agentId: "main", provider: "  " })).toThrow(/provider is required/);
    expect(() => registerPhoneLine({ agentId: " ", provider: "vapi" })).toThrow(/agentId is required/);
    expect(listApiKeys()).toHaveLength(0);
    expect(listPhoneLines()).toHaveLength(0);
  });

  it("fails closed without a public URL, before anything is written", () => {
    delete process.env.EASY_PUBLIC_URL;
    expect(() => registerPhoneLine({ agentId: "main", provider: "vapi" })).toThrow(NO_PUBLIC_URL_MESSAGE);
    expect(listApiKeys()).toHaveLength(0);
    expect(listPhoneLines()).toHaveLength(0);
    expect(listSubscriptions({ eventType: "webhook.fired" })).toHaveLength(0);
  });

  it("fires the armed callback for the line's webhook name", async () => {
    const { line } = registerPhoneLine({ agentId: "main", provider: "vapi" });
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
  it("revokes the key, drops the subscription and the callback, and deletes the row", () => {
    const receipt = registerPhoneLine({ agentId: "main", provider: "vapi" });
    const { lineId } = receipt.line;
    expect(removePhoneLine(lineId)).toEqual({ removed: true, line: receipt.line });
    expect(resolveApiKeyByToken(receipt.token)).toBeNull();
    expect(listSubscriptions({ eventType: "webhook.fired" })).toHaveLength(0);
    expect(listRegisteredCallbacks()).toEqual([]);
    expect(getPhoneLine(lineId)).toBeUndefined();
    expect(removePhoneLine(lineId)).toEqual({ removed: false });
  });
});

describe("installPhoneLineWebhooks", () => {
  it("re-arms one callback per registered line after the in-memory registry is lost", () => {
    const a = registerPhoneLine({ agentId: "main", provider: "vapi" });
    const b = registerPhoneLine({ agentId: "support", provider: "vapi" });
    consumerTesting.clear();
    expect(listRegisteredCallbacks()).toEqual([]);
    expect(installPhoneLineWebhooks()).toBe(2);
    expect(new Set(listRegisteredCallbacks())).toEqual(
      new Set([phoneLineWebhookCallbackId(a.line.lineId), phoneLineWebhookCallbackId(b.line.lineId)]),
    );
  });
});

describe("checkPhoneLine", () => {
  it("passes a freshly registered line with a full recipe, and names what is missing otherwise", () => {
    const full = registerPhoneLine({ agentId: "main", provider: "vapi", control: vapiControl });
    expect(checkPhoneLine(full.line)).toMatchObject({ ok: true });
    expect(checkPhoneLine(full.line).checks.map((check) => check.check)).toEqual([
      "public URL",
      "line key",
      "webhook subscription",
      "webhook callback",
      "control recipe",
    ]);

    const bare = registerPhoneLine({ agentId: "support", provider: "vapi" });
    consumerTesting.clear();
    removePhoneLine(full.line.lineId);
    const result = checkPhoneLine(bare.line);
    expect(result.ok).toBe(false);
    const byName = Object.fromEntries(result.checks.map((check) => [check.check, check]));
    expect(byName["webhook callback"]?.ok).toBe(false);
    expect(byName["control recipe"]?.ok).toBe(false);
    expect(byName["control recipe"]?.detail).toContain("no recipe stored");

    delete process.env.EASY_PUBLIC_URL;
    expect(checkPhoneLine(bare.line).checks[0]).toEqual({
      check: "public URL",
      ok: false,
      detail: NO_PUBLIC_URL_MESSAGE,
    });
  });
});
