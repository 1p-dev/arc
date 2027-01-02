/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearVaultAgainMemory, readVaultAgain, rememberVaultAgain } from "@/components/ui-cards/chat/vault-again";
import { readDraft, updateDraft } from "@/components/ui-cards/host/draft";
import { defaultConfig, isSignedOut, saveConfig, sessionFrom, SIGN_IN_STORAGE_KEY } from "@/gateway/settings";
import { seededGatewayConfig, SIDEKICK_FRAME_SIGN_IN } from "@/lib/sidekick-frame";
import { forgetTypingWhenSignedOut, listenForSignOut } from "./forget-typing";

const CARD = "ui_market";
const signedIn = { ...defaultConfig, url: "wss://arc.example/ws", sidecarUrl: "https://arc.example", sidecarToken: "session-1" }; // secret-scan-ok: a test value
/** What a session that ran out leaves (sessionRefresh.ts). */
const ranOut = { ...signedIn, url: "", sidecarToken: "" };
const type = () => {
  updateDraft(CARD, 1, (draft) => ({ ...draft, values: { "/stall": "The corner" } }));
  rememberVaultAgain(CARD, 1, 1, ["reader_key"]);
};
const typed = () => readDraft(CARD, 1) !== null && readVaultAgain(CARD, 1, 1).length === 1;
const gone = () => readDraft(CARD, 1) === null && readVaultAgain(CARD, 1, 1).length === 0;
/** The browser's word to this window that another one wrote the sign-in. */
const elsewhere = (config: unknown) =>
  window.dispatchEvent(new StorageEvent("storage", { key: SIGN_IN_STORAGE_KEY, newValue: JSON.stringify(config) }));

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  clearVaultAgainMemory();
  saveConfig(signedIn);
  type();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("what was typed into a card and never sent", () => {
  it("tells a person's own sign-out from a session that ran out", () => {
    expect(isSignedOut(JSON.stringify(signedIn))).toBe(false);
    expect(isSignedOut(JSON.stringify(ranOut))).toBe(false);
    expect(isSignedOut(JSON.stringify(defaultConfig))).toBe(true);
    expect(isSignedOut("not json")).toBe(false);
  });

  it("stays when a first sign-in, on the page for a new device or in Sidekick, has run out", () => {
    const login = { token: "session-1", gatewayUrl: "wss://arc.example/ws", user: { id: "u", username: "ada", role: "admin" } }; // secret-scan-ok: a test value
    const onPage = { ...defaultConfig, url: login.gatewayUrl, ...sessionFrom(login) };
    const inSidekick = seededGatewayConfig(defaultConfig, { type: SIDEKICK_FRAME_SIGN_IN, url: login.gatewayUrl, bootstrapToken: "one-time" }, ["arc.example"]); // secret-scan-ok: a test value
    for (const config of [onPage, inSidekick!]) {
      saveConfig({ ...config, url: "", bootstrapToken: "", sidecarToken: "" });
      forgetTypingWhenSignedOut();
      expect(typed()).toBe(true);
    }
  });

  it("stays when they press Sign in again on a connection that is stuck, here and in the other windows", () => {
    listenForSignOut();
    localStorage.removeItem(SIGN_IN_STORAGE_KEY);
    forgetTypingWhenSignedOut();
    window.dispatchEvent(new StorageEvent("storage", { key: SIGN_IN_STORAGE_KEY, newValue: null }));
    expect(typed()).toBe(true);
  });

  it("does not stop the page from starting where the browser blocks its storage", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    expect(() => listenForSignOut()).not.toThrow();
  });

  it("goes when the person signs out in this window, and stays when the session ran out", () => {
    forgetTypingWhenSignedOut();
    saveConfig(ranOut);
    forgetTypingWhenSignedOut();
    expect(typed()).toBe(true);
    saveConfig({ ...defaultConfig });
    forgetTypingWhenSignedOut();
    expect(gone()).toBe(true);
  });

  it("goes when they sign out in another window, though there has been a sign-in since, and nothing else goes with it", () => {
    sessionStorage.setItem("something-else", "x");
    listenForSignOut();
    elsewhere(ranOut);
    expect(typed()).toBe(true);
    // By the time this window hears of it, the stored sign-in is a later one.
    elsewhere(defaultConfig);
    expect(gone()).toBe(true);
    expect({ ...sessionStorage }).toEqual({ "something-else": "x" });
  });
});
