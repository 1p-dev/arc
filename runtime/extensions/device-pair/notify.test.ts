import { describe, expect, it } from "vitest";
import { formatPendingRequests, type PendingPairingRequest } from "./notify.ts";

describe("device-pair notify pending formatting", () => {
  it("includes role and scopes for pending requests", () => {
    const pending: PendingPairingRequest[] = [
      {
        requestId: "req-1",
        deviceId: "device-1",
        displayName: "dev one",
        platform: "ios",
        role: "operator",
        scopes: ["operator.admin", "operator.read"],
        remoteIp: "198.51.100.2",
      },
    ];

    const text = formatPendingRequests(pending);
    expect(text).toContain("Pending device pairing requests:");
    expect(text).toContain("name=dev one");
    expect(text).toContain("platform=ios");
    expect(text).toContain("role=operator");
    expect(text).toContain("scopes=operator.admin, operator.read");
    expect(text).toContain("ip=198.51.100.2");
  });

  it("falls back to roles list and no scopes when role/scopes are absent", () => {
    const pending: PendingPairingRequest[] = [
      {
        requestId: "req-2",
        deviceId: "device-2",
        roles: ["node", "operator"],
        scopes: [],
      },
    ];

    const text = formatPendingRequests(pending);
    expect(text).toContain("role=node, operator");
    expect(text).toContain("scopes=none");
  });

  it("says when a request is a computer that is already paired, by name", () => {
    // A clean reinstall mints a fresh keypair, so the same PC asks again as a
    // stranger (mai, 2026-09-11). The pending request knows only device ids;
    // the paired list is what puts a name to one.
    const pending: PendingPairingRequest[] = [
      {
        requestId: "req-3",
        deviceId: "device-new",
        displayName: "host.example.com",
        role: "node",
        sameMachineAs: ["device-old", "device-older"],
      },
    ];

    const text = formatPendingRequests(pending, [
      { deviceId: "device-old", displayName: "host.example.com" },
      { deviceId: "device-unrelated", displayName: "Mac Studio" },
    ]);
    expect(text).toContain("same machine as host.example.com, device-o, new install");

    // Nothing to say when nothing matches, and no listing of paired devices is
    // needed to say nothing.
    expect(formatPendingRequests([{ requestId: "req-4", deviceId: "device-1" }])).not.toContain("same machine");
  });
});
