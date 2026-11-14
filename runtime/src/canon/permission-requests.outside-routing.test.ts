import { describe, expect, it } from "vitest";
import {
  describePermissionRequest,
  describePermissionRequestOutcome,
  normalizePermissionRequestChange,
  permissionRequestKindIsInstanceWide,
} from "./permission-requests.js";

// The cards an agent's choice outside routing raises (canon/agent-model-choice.ts): a model allowed for a kind, an
// account put up for a kind, and a chat route whose rows are outside routing, one chat's own included.

const parties = { requester: "Nova", target: "Nova", self: true };

describe("the cards for a choice outside routing", () => {
  it("reads a model allowed for a kind, and asks about the instance", () => {
    const parsed = normalizePermissionRequestChange({
      kind: "model-allow",
      routingKind: "chat",
      provider: "openai",
      rowKey: "openai/gpt-6",
      label: "GPT-6",
    });
    expect(parsed).toMatchObject({ ok: true, change: { kind: "model-allow", rowKey: "openai/gpt-6" } });
    expect(permissionRequestKindIsInstanceWide("model-allow")).toBe(true);
    if (!parsed.ok) {
      return;
    }
    expect(describePermissionRequest(parties, parsed.change)).toBe(
      "Nova asks to let Player One use GPT-6 by itself for chat, although it is outside the routing list and may bill per token",
    );
    expect(describePermissionRequestOutcome(parties, parsed.change, "approved")).toContain("now uses GPT-6 by itself");
  });

  it("reads an account put up for a kind", () => {
    const parsed = normalizePermissionRequestChange({
      kind: "account-place",
      routingKind: "transcription",
      profileId: "openai:default",
      provider: "openai",
      label: "openai:default",
    });
    expect(parsed).toMatchObject({ ok: true, change: { kind: "account-place", profileId: "openai:default" } });
    expect(normalizePermissionRequestChange({ kind: "account-place", routingKind: "x", provider: "openai" })).toMatchObject(
      { ok: false },
    );
  });

  it("asks for one chat's own route outside routing, in its own words", () => {
    const parsed = normalizePermissionRequestChange({
      kind: "model-default",
      setting: "chat-route",
      provider: "openai",
      model: "gpt-6",
      label: "openai/gpt-6",
      route: { target: "chat:agent:main:chat-1", models: ["openai/gpt-6"] },
      outsideRouting: ["openai/gpt-6"],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    expect(describePermissionRequest(parties, parsed.change)).toBe(
      "Nova asks to use openai/gpt-6, which is outside the routing list and may bill per token, in this chat's own route, so that it reads openai/gpt-6",
    );
  });
});
