import { Value } from "@sinclair/typebox/value";
import { describe, expect, it } from "vitest";
import { LEGACY_GATEWAY_CLIENT_IDS } from "../../canon/legacy-names.js";
import { GATEWAY_CLIENT_IDS, isControlUiClientId, normalizeGatewayClientId } from "./client-info.js";
import { GatewayClientIdSchema } from "./schema/primitives.js";

describe("gateway client id", () => {
  it("admits every known id on the connect schema and nothing else", () => {
    for (const id of Object.values(GATEWAY_CLIENT_IDS)) {
      expect(Value.Check(GatewayClientIdSchema, id), id).toBe(true);
    }
    // The union is closed. The stop-caller lane leans on this when it puts the
    // client id into a worker's prompt.
    expect(Value.Check(GatewayClientIdSchema, "player-one-control-ui-2")).toBe(false);
    expect(Value.Check(GatewayClientIdSchema, "anything-else")).toBe(false);
  });

  it("normalises a known id and refuses an unknown one", () => {
    expect(normalizeGatewayClientId("player-one-control-ui")).toBe("player-one-control-ui");
    expect(normalizeGatewayClientId(" Player-One-Control-UI ")).toBe("player-one-control-ui");
    expect(normalizeGatewayClientId("player-one-macos")).toBe("player-one-macos");
    expect(normalizeGatewayClientId("player-one-nonsense")).toBeUndefined();
    expect(normalizeGatewayClientId(undefined)).toBeUndefined();
  });

  it("recognises the Control UI", () => {
    expect(isControlUiClientId("player-one-control-ui")).toBe(true);
    expect(isControlUiClientId("webchat-ui")).toBe(false);
    expect(isControlUiClientId(undefined)).toBe(false);
  });

  it("admits an older client's id at the handshake and reads it as ours (ruling 45)", () => {
    for (const [old, next] of Object.entries(LEGACY_GATEWAY_CLIENT_IDS)) {
      expect(Value.Check(GatewayClientIdSchema, old), old).toBe(true);
      expect(normalizeGatewayClientId(old), old).toBe(next);
    }
    expect(isControlUiClientId("easy-control-ui")).toBe(true);
    expect(isControlUiClientId(" OpenClaw-Control-UI ")).toBe(true);
    expect(Value.Check(GatewayClientIdSchema, "easy-cli")).toBe(false);
  });
});
