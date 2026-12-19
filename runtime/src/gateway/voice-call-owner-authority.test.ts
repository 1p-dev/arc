import { describe, expect, it, vi } from "vitest";
import { TELEPHONY_TRANSPORT } from "../voice/telephony/entries.js";
import { ADMIN_SCOPE } from "./method-scopes.js";
import {
  type CallOwnerAuthorityDeps,
  stampCallOwnerAuthority,
  stampVoiceSessionOrigin,
  type VoiceSessionOriginDeps,
} from "./voice-call-owner-authority.js";

function deps(overrides: Partial<CallOwnerAuthorityDeps> = {}) {
  const stamp = vi.fn(async (_params: { storePath: string; sessionKey: string }) => true);
  return {
    stamp,
    deps: {
      isHostedChat: () => false,
      storePathFor: () => "/state/agents/wanda/sessions.json",
      stamp,
      ...overrides,
    } satisfies CallOwnerAuthorityDeps,
  };
}

const sessionKey = "agent:wanda:voice:7443a7de";

describe("stampCallOwnerAuthority", () => {
  it("stamps the chat of a call the operator started on their own connection", async () => {
    const { stamp, deps: given } = deps();
    await expect(stampCallOwnerAuthority({ sessionKey, scopes: [ADMIN_SCOPE] }, given)).resolves.toBe(true);
    expect(stamp).toHaveBeenCalledWith({ storePath: "/state/agents/wanda/sessions.json", sessionKey });
  });

  it("never mints the stamp for a connection without the owner's scope", async () => {
    const { stamp, deps: given } = deps();
    await expect(stampCallOwnerAuthority({ sessionKey, scopes: ["operator.write"] }, given)).resolves.toBe(false);
    await expect(stampCallOwnerAuthority({ sessionKey, scopes: undefined }, given)).resolves.toBe(false);
    expect(stamp).not.toHaveBeenCalled();
  });

  it("leaves a chat another installation opened alone, since a guest writes there too", async () => {
    const { stamp, deps: given } = deps({ isHostedChat: () => true });
    await expect(stampCallOwnerAuthority({ sessionKey, scopes: [ADMIN_SCOPE] }, given)).resolves.toBe(false);
    expect(stamp).not.toHaveBeenCalled();
  });

  it("does nothing for a chat with no store yet", async () => {
    const { stamp, deps: given } = deps({ storePathFor: () => undefined });
    await expect(stampCallOwnerAuthority({ sessionKey, scopes: [ADMIN_SCOPE] }, given)).resolves.toBe(false);
    expect(stamp).not.toHaveBeenCalled();
  });
});

function originDeps(overrides: Partial<VoiceSessionOriginDeps> = {}) {
  const stampOrigin = vi.fn(async () => true);
  return {
    stampOrigin,
    deps: {
      isHostedChat: () => false,
      isLocalAgent: () => true,
      storePathFor: () => "/state/agents/wanda/sessions.json",
      stampOrigin,
      ...overrides,
    } satisfies VoiceSessionOriginDeps,
  };
}

describe("stampVoiceSessionOrigin", () => {
  it("stamps operator origin on a brand-new local non-telephony :voice: row", async () => {
    const { stampOrigin, deps: given } = originDeps();
    await expect(
      stampVoiceSessionOrigin({ sessionKey, origin: "operator", isNewRow: true, transport: "webrtc" }, given),
    ).resolves.toBe(true);
    expect(stampOrigin).toHaveBeenCalledWith({
      storePath: "/state/agents/wanda/sessions.json",
      sessionKey,
      origin: "operator",
    });
  });

  it("never upgrades a preexisting row, a non-:voice: key, or a telephony call", async () => {
    const { stampOrigin, deps: given } = originDeps();
    await expect(
      stampVoiceSessionOrigin({ sessionKey, origin: "operator", isNewRow: false, transport: "webrtc" }, given),
    ).resolves.toBe(false);
    await expect(
      stampVoiceSessionOrigin(
        { sessionKey: "agent:wanda:aa:chat-1", origin: "operator", isNewRow: true, transport: "webrtc" },
        given,
      ),
    ).resolves.toBe(false);
    await expect(
      stampVoiceSessionOrigin(
        { sessionKey, origin: "operator", isNewRow: true, transport: TELEPHONY_TRANSPORT },
        given,
      ),
    ).resolves.toBe(false);
    expect(stampOrigin).not.toHaveBeenCalled();
  });

  it("narrows hosted or non-local :voice: rows to api instead of operator", async () => {
    const hosted = originDeps({ isHostedChat: () => true });
    await expect(
      stampVoiceSessionOrigin({ sessionKey, origin: "operator", isNewRow: true, transport: "webrtc" }, hosted.deps),
    ).resolves.toBe(true);
    expect(hosted.stampOrigin).toHaveBeenCalledWith(expect.objectContaining({ origin: "api" }));

    const sandboxed = originDeps({ isLocalAgent: () => false });
    await expect(
      stampVoiceSessionOrigin({ sessionKey, origin: "operator", isNewRow: true, transport: "webrtc" }, sandboxed.deps),
    ).resolves.toBe(true);
    expect(sandboxed.stampOrigin).toHaveBeenCalledWith(expect.objectContaining({ origin: "api" }));
  });
});
