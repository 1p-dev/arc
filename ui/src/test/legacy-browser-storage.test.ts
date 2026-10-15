// Browser storage an older build wrote under its own names (operator ruling
// 45): unsent drafts and the durable outbox under `agency-agent:`, and the
// device token under `easy-device-auth`. Each moves to its new name on first
// load and the old key goes; an outbox entry keeps its idempotency id, so a
// send retried after the move is still the same send.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LEGACY_UI_DEVICE_AUTH_STORAGE_KEY,
  LEGACY_UI_STORAGE_KEY_PREFIXES,
} from "../../../runtime/src/canon/legacy-names.js";
import { CHAT_QUEUE_STORAGE_PREFIX, chatQueueStorageKey, normaliseStoredChatQueueState } from "@/lib/chat-queue-storage";
import { UPLOAD_CHECKPOINTS_STORAGE_KEY } from "@/lib/chat-upload-checkpoints";
import { COMPOSER_DRAFT_STORAGE_PREFIX, composerDraftStorageKey, readComposerDraft } from "@/lib/composer-drafts";
import { migrateLegacyBrowserStorage } from "@/lib/legacy-browser-storage";
import {
  TOKEN_STORAGE_KEY,
  clearAllDeviceTokens,
  clearDeviceTokenStore,
  loadDeviceToken,
  saveDeviceTokenStore,
} from "@/gateway/device-identity";

const OLD_DRAFT_PREFIX = "agency-agent:composer-draft:";
const OLD_QUEUE_PREFIX = "agency-agent:chat-queue:";
const OLD_CHECKPOINTS_KEY = "agency-agent:upload-checkpoints";
const SESSION = "agent:main:aa:11111111-2222-3333-4444-555555555555";

function keys(): string[] {
  return Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index) ?? "").sort();
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("the old names", () => {
  it("map onto the prefixes the draft and outbox owners write today", () => {
    expect(LEGACY_UI_STORAGE_KEY_PREFIXES).toEqual({
      [OLD_DRAFT_PREFIX]: COMPOSER_DRAFT_STORAGE_PREFIX,
      [OLD_QUEUE_PREFIX]: CHAT_QUEUE_STORAGE_PREFIX,
      [OLD_CHECKPOINTS_KEY]: UPLOAD_CHECKPOINTS_STORAGE_KEY,
    });
    expect(LEGACY_UI_DEVICE_AUTH_STORAGE_KEY).toBe("easy-device-auth");
    expect(TOKEN_STORAGE_KEY).toBe("player-one-device-auth");
  });
});

describe("drafts and the outbox", () => {
  it("move to the new prefix, byte for byte, and the old keys go", () => {
    const now = Date.now();
    const draft = JSON.stringify({ version: 1, text: "half a thought", updatedAt: now });
    const outbox = JSON.stringify({
      version: 1,
      paused: false,
      editingId: null,
      pending: [
        { id: "idem-7f3a", text: "send me once", createdAt: now, serverDeliveryId: "delivery-1", serverAttemptId: "attempt-1" },
      ],
    });
    localStorage.setItem(`${OLD_DRAFT_PREFIX}${SESSION}`, draft);
    localStorage.setItem(`${OLD_QUEUE_PREFIX}${SESSION}`, outbox);
    localStorage.setItem("aa-theme", "dark");

    migrateLegacyBrowserStorage();

    expect(keys()).toEqual(["aa-theme", chatQueueStorageKey(SESSION), composerDraftStorageKey(SESSION)].sort());
    expect(localStorage.getItem(composerDraftStorageKey(SESSION))).toBe(draft);
    expect(localStorage.getItem(chatQueueStorageKey(SESSION))).toBe(outbox);
    expect(readComposerDraft(SESSION)).toBe("half a thought");
    // The entry is the same send: its id is the idempotency key the retry uses.
    const queued = normaliseStoredChatQueueState(localStorage.getItem(chatQueueStorageKey(SESSION))!, now);
    expect(queued?.state.pending).toEqual([
      expect.objectContaining({ id: "idem-7f3a", serverDeliveryId: "delivery-1", serverAttemptId: "attempt-1" }),
    ]);
  });

  it("keeps a value already under the new name, as the newer one, and still drops the old", () => {
    localStorage.setItem(`${OLD_DRAFT_PREFIX}${SESSION}`, "old");
    localStorage.setItem(composerDraftStorageKey(SESSION), "new");
    migrateLegacyBrowserStorage();
    expect(localStorage.getItem(composerDraftStorageKey(SESSION))).toBe("new");
    expect(localStorage.getItem(`${OLD_DRAFT_PREFIX}${SESSION}`)).toBeNull();
  });

  it("is a no-op the second time, and touches nothing that only contains the letters", () => {
    localStorage.setItem("x-agency-agent:chat-queue:a", "kept");
    localStorage.setItem("agency-agent:notes:corner-side", "kept");
    migrateLegacyBrowserStorage();
    migrateLegacyBrowserStorage();
    expect(keys()).toEqual(["agency-agent:notes:corner-side", "x-agency-agent:chat-queue:a"]);
  });

  it("leaves the old key in place when the new one cannot be written, and never throws", () => {
    localStorage.setItem(`${OLD_QUEUE_PREFIX}${SESSION}`, "pending");
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    expect(() => migrateLegacyBrowserStorage()).not.toThrow();
    setItem.mockRestore();
    expect(localStorage.getItem(`${OLD_QUEUE_PREFIX}${SESSION}`)).toBe("pending");
    // And the next load finishes the move.
    migrateLegacyBrowserStorage();
    expect(localStorage.getItem(chatQueueStorageKey(SESSION))).toBe("pending");
  });

  it("does nothing when storage itself is unavailable", () => {
    const blocked = {
      get length(): number {
        throw new DOMException("blocked", "SecurityError");
      },
    } as unknown as Storage;
    expect(() => migrateLegacyBrowserStorage(blocked)).not.toThrow();
  });
});

describe("the upload checkpoints", () => {
  it("move from the old key to the new one, byte for byte, and the old key goes", () => {
    const value = JSON.stringify({ "upload-1": { offset: 4096 } });
    localStorage.setItem(OLD_CHECKPOINTS_KEY, value);

    migrateLegacyBrowserStorage();

    expect(localStorage.getItem(UPLOAD_CHECKPOINTS_STORAGE_KEY)).toBe(value);
    expect(localStorage.getItem(OLD_CHECKPOINTS_KEY)).toBeNull();
  });
});

describe("the device token", () => {
  const stored = (deviceId: string, token: string) =>
    JSON.stringify({ version: 1, deviceId, token, role: "operator", scopes: [], updatedAtMs: 1 });

  it("is read from the old key once, moved to the new one, and the old key goes", () => {
    localStorage.setItem(LEGACY_UI_DEVICE_AUTH_STORAGE_KEY, stored("device-1", "token-1"));
    expect(loadDeviceToken("device-1")).toBe("token-1");
    expect(localStorage.getItem(LEGACY_UI_DEVICE_AUTH_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(TOKEN_STORAGE_KEY)).toBe(stored("device-1", "token-1"));
    expect(loadDeviceToken("device-2")).toBeNull();
  });

  it("prefers a token already under the new name", () => {
    saveDeviceTokenStore({ deviceId: "device-1", token: "fresh", role: "operator", scopes: [] });
    localStorage.setItem(LEGACY_UI_DEVICE_AUTH_STORAGE_KEY, stored("device-1", "stale"));
    expect(loadDeviceToken("device-1")).toBe("fresh");
    expect(localStorage.getItem(LEGACY_UI_DEVICE_AUTH_STORAGE_KEY)).toBeNull();
  });

  it("is gone under both names after a sign out, even when it was never read", () => {
    localStorage.setItem(LEGACY_UI_DEVICE_AUTH_STORAGE_KEY, stored("device-1", "token-1"));
    saveDeviceTokenStore({ deviceId: "device-1", token: "token-2", role: "operator", scopes: [] });
    clearAllDeviceTokens();
    expect(localStorage.getItem(LEGACY_UI_DEVICE_AUTH_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(TOKEN_STORAGE_KEY)).toBeNull();
    expect(loadDeviceToken("device-1")).toBeNull();
  });

  it("is gone after a revocation of its device, whichever name it was under", () => {
    localStorage.setItem(LEGACY_UI_DEVICE_AUTH_STORAGE_KEY, stored("device-1", "token-1"));
    clearDeviceTokenStore("device-1");
    expect(keys()).toEqual([]);
  });
});
