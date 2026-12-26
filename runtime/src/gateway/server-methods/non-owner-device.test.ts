import { describe, expect, it } from "vitest";
import { ADMIN_SCOPE, APPROVALS_SCOPE, PAIRING_SCOPE, READ_SCOPE, WRITE_SCOPE } from "../method-scopes.js";
import {
  isNonOwnerDeviceConnection,
  NON_OWNER_DEVICE_INPUT_PROVENANCE,
  nonOwnerDeviceTurnProvenance,
} from "./non-owner-device.js";
import type { GatewayClient } from "./types.js";

function makeClient(
  overrides: Partial<GatewayClient> & { scopes?: string[]; clientId?: string; mode?: string; deviceId?: string } = {},
): GatewayClient {
  return {
    connect: {
      minProtocol: 3,
      maxProtocol: 3,
      role: "operator",
      scopes: overrides.scopes ?? [READ_SCOPE, WRITE_SCOPE],
      client: {
        id: overrides.clientId ?? "player-one-control-ui",
        mode: overrides.mode ?? "webchat",
        version: "1.0.0",
        platform: "web",
      },
      ...(overrides.deviceId ? { device: { id: overrides.deviceId } } : {}),
    },
    ...(overrides.internal ? { internal: overrides.internal } : {}),
  } as GatewayClient;
}

describe("isNonOwnerDeviceConnection", () => {
  it("returns true for a write-only operator device connection without admin scope", () => {
    expect(isNonOwnerDeviceConnection(makeClient({ scopes: [READ_SCOPE, WRITE_SCOPE] }))).toBe(true);
    expect(isNonOwnerDeviceConnection(makeClient({ scopes: [WRITE_SCOPE], clientId: "cli", mode: "cli" }))).toBe(true);
    expect(
      isNonOwnerDeviceConnection(
        makeClient({
          scopes: [READ_SCOPE, WRITE_SCOPE],
          clientId: "gateway-client",
          mode: "backend",
          deviceId: "paired-write-only-device",
        }),
      ),
    ).toBe(true);
    expect(
      isNonOwnerDeviceConnection(
        makeClient({
          scopes: [READ_SCOPE, WRITE_SCOPE],
          clientId: "gateway-client",
          mode: "backend",
          internal: { platformToken: { subject: "u1", deviceId: "d1", end: () => {} } as never },
        }),
      ),
    ).toBe(true);
    expect(
      isNonOwnerDeviceConnection(
        makeClient({
          scopes: [READ_SCOPE, WRITE_SCOPE],
          internal: { platformToken: { subject: "u1", deviceId: "d1", end: () => {} } as never },
        }),
      ),
    ).toBe(true);
    expect(
      isNonOwnerDeviceConnection(
        makeClient({
          scopes: [READ_SCOPE, WRITE_SCOPE],
          internal: {
            allowModelOverride: false,
            allowInternalSystemEntry: false,
            allowMessageOrigin: false,
          },
        }),
      ),
    ).toBe(true);
    expect(
      isNonOwnerDeviceConnection(
        makeClient({
          scopes: [READ_SCOPE, WRITE_SCOPE],
          internal: { unknownExternalMeta: "x" } as never,
        }),
      ),
    ).toBe(true);
  });

  it("returns false for owner connections across web, phone, CLI, and hosted platform sign-in", () => {
    const allScopes = [ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE, APPROVALS_SCOPE, PAIRING_SCOPE];
    expect(isNonOwnerDeviceConnection(makeClient({ scopes: allScopes }))).toBe(false);
    expect(
      isNonOwnerDeviceConnection(
        makeClient({
          scopes: allScopes,
          clientId: "player-one-ios",
          mode: "ui",
          internal: { platformToken: { subject: "u1", deviceId: "d1", end: () => {} } as never },
        }),
      ),
    ).toBe(false);
    expect(
      isNonOwnerDeviceConnection(
        makeClient({
          scopes: [ADMIN_SCOPE],
          clientId: "cli",
          mode: "cli",
        }),
      ),
    ).toBe(false);
  });

  it("returns false for internal runtime dispatches and dedicated caller gates", () => {
    expect(isNonOwnerDeviceConnection(null)).toBe(false);
    expect(isNonOwnerDeviceConnection(undefined)).toBe(false);
    expect(isNonOwnerDeviceConnection({ connect: { scopes: [WRITE_SCOPE] } } as GatewayClient)).toBe(false);
    expect(
      isNonOwnerDeviceConnection({
        connect: { client: { id: "webchat-ui", mode: "webchat", version: "1", platform: "web" } },
      } as GatewayClient),
    ).toBe(false);
    expect(
      isNonOwnerDeviceConnection({
        connect: {
          client: { id: "player-one-control-ui", mode: "backend", version: "test", platform: "test" },
          scopes: [WRITE_SCOPE],
        },
      } as GatewayClient),
    ).toBe(false);
    expect(
      isNonOwnerDeviceConnection(
        makeClient({
          scopes: [WRITE_SCOPE],
          clientId: "gateway-client",
          mode: "backend",
        }),
      ),
    ).toBe(false);
    expect(
      isNonOwnerDeviceConnection(
        makeClient({
          scopes: [WRITE_SCOPE],
          clientId: "gateway-client",
          mode: "backend",
          deviceId: "synthetic-with-device",
          internal: {
            syntheticOperator: true,
            allowModelOverride: false,
            allowInternalSystemEntry: false,
            allowEphemeralSessionDelete: false,
            allowRemoteAuthorAttribution: false,
            allowMessageOrigin: false,
          },
        }),
      ),
    ).toBe(false);
    expect(
      isNonOwnerDeviceConnection(
        makeClient({
          scopes: [WRITE_SCOPE],
          clientId: "cli",
          mode: "cli",
          internal: { localHostOperator: true },
        }),
      ),
    ).toBe(false);
    expect(
      isNonOwnerDeviceConnection(
        makeClient({
          scopes: [WRITE_SCOPE],
          clientId: "gateway-client",
          mode: "backend",
          internal: { localRuntimeCapability: { scope: "backend" } as never },
        }),
      ),
    ).toBe(false);
    expect(
      isNonOwnerDeviceConnection(
        makeClient({
          scopes: [WRITE_SCOPE],
          clientId: "gateway-client",
          mode: "backend",
          internal: { engramAdmission: {} },
        }),
      ),
    ).toBe(false);
    expect(
      isNonOwnerDeviceConnection(
        makeClient({
          scopes: [WRITE_SCOPE],
          clientId: "gateway-client",
          mode: "backend",
          internal: { ownerTurnAuthority: true },
        }),
      ),
    ).toBe(false);
    expect(
      isNonOwnerDeviceConnection(
        makeClient({
          scopes: [WRITE_SCOPE],
          clientId: "gateway-client",
          mode: "backend",
          internal: { operatorQueuedMessage: true },
        }),
      ),
    ).toBe(false);
    expect(
      isNonOwnerDeviceConnection(
        makeClient({
          scopes: [WRITE_SCOPE],
          clientId: "gateway-client",
          mode: "backend",
          internal: { allowPoolOverride: true },
        }),
      ),
    ).toBe(false);
    expect(
      isNonOwnerDeviceConnection(
        makeClient({
          scopes: [WRITE_SCOPE],
          clientId: "gateway-client",
          mode: "backend",
          internal: { trustedRunAuthority: "owner" },
        }),
      ),
    ).toBe(false);
    expect(
      isNonOwnerDeviceConnection(
        makeClient({
          scopes: [WRITE_SCOPE],
          clientId: "gateway-client",
          mode: "backend",
          internal: { allowMessageOrigin: true },
        }),
      ),
    ).toBe(false);
    expect(
      isNonOwnerDeviceConnection(
        makeClient({
          scopes: [WRITE_SCOPE],
          clientId: "gateway-client",
          mode: "backend",
          internal: { allowInternalSystemEntry: true },
        }),
      ),
    ).toBe(false);
    expect(
      isNonOwnerDeviceConnection(
        makeClient({
          scopes: [WRITE_SCOPE],
          clientId: "gateway-client",
          mode: "backend",
          internal: { allowRemoteAuthorAttribution: true },
        }),
      ),
    ).toBe(false);
    expect(
      isNonOwnerDeviceConnection(
        makeClient({
          scopes: [WRITE_SCOPE],
          clientId: "gateway-client",
          mode: "backend",
          internal: { uiCardChannelPress: { uiId: "u1", channel: "telegram", senderId: "s1" } },
        }),
      ),
    ).toBe(false);
    expect(
      isNonOwnerDeviceConnection(
        makeClient({
          scopes: [READ_SCOPE, WRITE_SCOPE],
          internal: {
            app: {
              source: "arc",
              name: "arc-live",
              scopeProjectId: "p1",
              credential: "cred", // secret-scan-ok
              mintedByOwner: true,
            },
          },
        }),
      ),
    ).toBe(false);
    expect(
      isNonOwnerDeviceConnection(
        makeClient({
          scopes: [READ_SCOPE, WRITE_SCOPE],
          internal: { platformCaller: { actor: "svc" } as never },
        }),
      ),
    ).toBe(false);
    expect(
      isNonOwnerDeviceConnection(
        makeClient({
          scopes: [WRITE_SCOPE],
          internal: { apiKeyCaller: { keyId: "k1", scopes: ["mcp.chat"] } as never },
        }),
      ),
    ).toBe(false);
  });

  it("stamps origin api onto non-owner device provenance", () => {
    expect(nonOwnerDeviceTurnProvenance()).toEqual(NON_OWNER_DEVICE_INPUT_PROVENANCE);
    expect(nonOwnerDeviceTurnProvenance({ kind: "external_user", sourceChannel: "acp" })).toEqual({
      kind: "external_user",
      sourceChannel: "acp",
      origin: "api",
    });
  });
});
