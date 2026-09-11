import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { issueDeviceBootstrapToken, verifyDeviceBootstrapToken } from "./device-bootstrap.js";
import {
  approveDevicePairing,
  ensureDeviceToken,
  getPairedDevice,
  isDeviceRevoked,
  listDevicePairing,
  removePairedDevice,
  findPairedDevicesByMachineId,
  requestDevicePairing,
  revokeDeviceToken,
  rotateDeviceToken,
  verifyDeviceToken,
  type PairedDevice,
  type RotateDeviceTokenResult,
} from "./device-pairing.js";
import { resolvePairingPaths } from "./pairing-files.js";

async function setupPairedOperatorDevice(baseDir: string, scopes: string[]) {
  const request = await requestDevicePairing(
    {
      deviceId: "device-1",
      publicKey: "public-key-1",
      role: "operator",
      scopes,
    },
    baseDir,
  );
  await approveDevicePairing(request.request.requestId, baseDir);
}

async function setupPairedNodeDevice(baseDir: string) {
  const request = await requestDevicePairing(
    {
      deviceId: "device-1",
      publicKey: "public-key-1",
      role: "node",
      scopes: [],
    },
    baseDir,
  );
  await approveDevicePairing(request.request.requestId, baseDir);
}

async function setupOperatorToken(scopes: string[]) {
  const baseDir = await mkdtemp(join(tmpdir(), "easy-device-pairing-"));
  await setupPairedOperatorDevice(baseDir, scopes);
  const paired = await getPairedDevice("device-1", baseDir);
  const token = requireToken(paired?.tokens?.operator?.token);
  return { baseDir, token };
}

function verifyOperatorToken(params: { baseDir: string; token: string; scopes: string[] }) {
  return verifyDeviceToken({
    deviceId: "device-1",
    token: params.token,
    role: "operator",
    scopes: params.scopes,
    baseDir: params.baseDir,
  });
}

function requireToken(token: string | undefined): string {
  expect(typeof token).toBe("string");
  if (typeof token !== "string") {
    throw new Error("expected operator token to be issued");
  }
  return token;
}

function requireRotatedEntry(result: RotateDeviceTokenResult) {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(`expected rotated token entry, got ${result.reason}`);
  }
  return result.entry;
}

async function overwritePairedOperatorTokenScopes(baseDir: string, scopes: string[]) {
  const { pairedPath } = resolvePairingPaths(baseDir, "devices");
  const pairedByDeviceId = JSON.parse(await readFile(pairedPath, "utf8")) as Record<string, PairedDevice>;
  const device = pairedByDeviceId["device-1"];
  expect(device?.tokens?.operator).toBeDefined();
  if (!device?.tokens?.operator) {
    throw new Error("expected paired operator token");
  }
  device.tokens.operator.scopes = scopes;
  await writeFile(pairedPath, JSON.stringify(pairedByDeviceId, null, 2));
}

async function mutatePairedOperatorDevice(baseDir: string, mutate: (device: PairedDevice) => void) {
  const { pairedPath } = resolvePairingPaths(baseDir, "devices");
  const pairedByDeviceId = JSON.parse(await readFile(pairedPath, "utf8")) as Record<string, PairedDevice>;
  const device = pairedByDeviceId["device-1"];
  expect(device).toBeDefined();
  if (!device) {
    throw new Error("expected paired operator device");
  }
  mutate(device);
  await writeFile(pairedPath, JSON.stringify(pairedByDeviceId, null, 2));
}

async function clearPairedOperatorApprovalBaseline(baseDir: string) {
  await mutatePairedOperatorDevice(baseDir, (device) => {
    delete device.approvedScopes;
    delete device.scopes;
  });
}

describe("device pairing tokens", () => {
  test("reuses existing pending requests for the same device", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "easy-device-pairing-"));
    const first = await requestDevicePairing(
      {
        deviceId: "device-1",
        publicKey: "public-key-1",
      },
      baseDir,
    );
    const second = await requestDevicePairing(
      {
        deviceId: "device-1",
        publicKey: "public-key-1",
      },
      baseDir,
    );

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.request.requestId).toBe(first.request.requestId);
  });

  test("supersedes pending requests when requested roles/scopes change", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "easy-device-pairing-"));
    const first = await requestDevicePairing(
      {
        deviceId: "device-1",
        publicKey: "public-key-1",
        role: "node",
        scopes: [],
      },
      baseDir,
    );
    const second = await requestDevicePairing(
      {
        deviceId: "device-1",
        publicKey: "public-key-1",
        role: "operator",
        scopes: ["operator.read", "operator.write"],
      },
      baseDir,
    );

    expect(second.created).toBe(true);
    expect(second.request.requestId).not.toBe(first.request.requestId);
    expect(second.request.role).toBe("operator");
    expect(second.request.roles).toEqual(expect.arrayContaining(["node", "operator"]));
    expect(second.request.scopes).toEqual(expect.arrayContaining(["operator.read", "operator.write"]));

    const list = await listDevicePairing(baseDir);
    expect(list.pending).toHaveLength(1);
    expect(list.pending[0]?.requestId).toBe(second.request.requestId);

    await approveDevicePairing(second.request.requestId, baseDir);
    const paired = await getPairedDevice("device-1", baseDir);
    expect(paired?.roles).toEqual(expect.arrayContaining(["node", "operator"]));
    expect(paired?.scopes).toEqual(expect.arrayContaining(["operator.read", "operator.write"]));
  });

  test("keeps superseded requests interactive when an existing pending request is interactive", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "easy-device-pairing-"));
    const first = await requestDevicePairing(
      {
        deviceId: "device-1",
        publicKey: "public-key-1",
        role: "node",
        scopes: [],
        silent: false,
      },
      baseDir,
    );
    expect(first.request.silent).toBe(false);

    const second = await requestDevicePairing(
      {
        deviceId: "device-1",
        publicKey: "public-key-1",
        role: "operator",
        scopes: ["operator.read"],
        silent: true,
      },
      baseDir,
    );

    expect(second.created).toBe(true);
    expect(second.request.requestId).not.toBe(first.request.requestId);
    expect(second.request.silent).toBe(false);
  });

  test("rejects bootstrap token replay before pending scope escalation can be approved", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "easy-device-pairing-"));
    const issued = await issueDeviceBootstrapToken({
      baseDir,
      roles: ["operator"],
      scopes: ["operator.read"],
    });

    await expect(
      verifyDeviceBootstrapToken({
        token: issued.token,
        deviceId: "device-1",
        publicKey: "public-key-1",
        role: "operator",
        scopes: ["operator.read"],
        baseDir,
      }),
    ).resolves.toEqual({ ok: true });

    const first = await requestDevicePairing(
      {
        deviceId: "device-1",
        publicKey: "public-key-1",
        role: "operator",
        scopes: ["operator.read"],
      },
      baseDir,
    );

    await expect(
      verifyDeviceBootstrapToken({
        token: issued.token,
        deviceId: "device-1",
        publicKey: "public-key-1",
        role: "operator",
        scopes: ["operator.admin"],
        baseDir,
      }),
    ).resolves.toEqual({ ok: false, reason: "bootstrap_token_invalid" });

    await approveDevicePairing(first.request.requestId, baseDir);
    const paired = await getPairedDevice("device-1", baseDir);
    expect(paired?.scopes).toEqual(["operator.read"]);
    expect(paired?.approvedScopes).toEqual(["operator.read"]);
    expect(paired?.tokens?.operator?.scopes).toEqual(["operator.read"]);
  });

  test("generates base64url device tokens with 256-bit entropy output length", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "easy-device-pairing-"));
    await setupPairedOperatorDevice(baseDir, ["operator.admin"]);

    const paired = await getPairedDevice("device-1", baseDir);
    const token = requireToken(paired?.tokens?.operator?.token);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(token, "base64url")).toHaveLength(32);
  });

  test("allows down-scoping from admin and preserves approved scope baseline", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "easy-device-pairing-"));
    await setupPairedOperatorDevice(baseDir, ["operator.admin"]);

    const downscoped = await rotateDeviceToken({
      deviceId: "device-1",
      role: "operator",
      scopes: ["operator.read"],
      baseDir,
    });
    expect(downscoped.ok).toBe(true);
    let paired = await getPairedDevice("device-1", baseDir);
    expect(paired?.tokens?.operator?.scopes).toEqual(["operator.read"]);
    expect(paired?.scopes).toEqual(["operator.admin"]);
    expect(paired?.approvedScopes).toEqual(["operator.admin"]);

    const reused = await rotateDeviceToken({
      deviceId: "device-1",
      role: "operator",
      baseDir,
    });
    expect(reused.ok).toBe(true);
    paired = await getPairedDevice("device-1", baseDir);
    expect(paired?.tokens?.operator?.scopes).toEqual(["operator.read"]);
  });

  test("stores the machine a device claimed, and keeps it when a later connect is quiet about it", async () => {
    // Operator ruling 2026-09-11: the companion says what machine it is, and the
    // record holds it so an OFFLINE computer can still answer the question.
    // Descriptive, so it survives a repair pairing that says nothing about the
    // hardware -- unlike platform, it is neither signed nor pinned.
    const baseDir = await mkdtemp(join(tmpdir(), "easy-device-pairing-"));
    const first = await requestDevicePairing(
      {
        deviceId: "device-1",
        publicKey: "public-key-1",
        role: "node",
        scopes: [],
        platform: "macos 15.6",
        hardware: "MacBook Air (Mac15,12), Apple M3, 16 GB",
      },
      baseDir,
    );
    expect(first.request.hardware).toBe("MacBook Air (Mac15,12), Apple M3, 16 GB");
    await approveDevicePairing(first.request.requestId, baseDir);
    expect((await getPairedDevice("device-1", baseDir))?.hardware).toBe("MacBook Air (Mac15,12), Apple M3, 16 GB");

    const repair = await requestDevicePairing(
      { deviceId: "device-1", publicKey: "public-key-1", role: "node", scopes: [] },
      baseDir,
    );
    await approveDevicePairing(repair.request.requestId, baseDir);
    expect((await getPairedDevice("device-1", baseDir))?.hardware).toBe("MacBook Air (Mac15,12), Apple M3, 16 GB");

    // The control: a device that says a NEW machine is believed, so the record
    // is not merely write-once.
    const swapped = await requestDevicePairing(
      {
        deviceId: "device-1",
        publicKey: "public-key-1",
        role: "node",
        scopes: [],
        hardware: "Mac Studio (Mac14,13), Apple M2 Max, 64 GB",
      },
      baseDir,
    );
    await approveDevicePairing(swapped.request.requestId, baseDir);
    expect((await getPairedDevice("device-1", baseDir))?.hardware).toBe("Mac Studio (Mac14,13), Apple M2 Max, 64 GB");
  });

  test("stores the hashed machine, keeps it when a later connect is quiet, and takes a new one", async () => {
    // The machine id is descriptive like the hardware phrase: it survives a
    // repair pairing that says nothing about the machine, because it describes
    // a computer rather than a session. A device that reports a NEW one is
    // believed -- the record is not write-once.
    const machineId = "a".repeat(64);
    const baseDir = await mkdtemp(join(tmpdir(), "easy-device-pairing-"));
    const first = await requestDevicePairing(
      { deviceId: "device-1", publicKey: "public-key-1", role: "node", scopes: [], machineId },
      baseDir,
    );
    expect(first.request.machineId).toBe(machineId);
    expect(first.request.sameMachineAs, "nothing is paired yet, so nothing to be the same as").toBeUndefined();
    await approveDevicePairing(first.request.requestId, baseDir);
    expect((await getPairedDevice("device-1", baseDir))?.machineId).toBe(machineId);

    const quiet = await requestDevicePairing(
      { deviceId: "device-1", publicKey: "public-key-1", role: "node", scopes: [] },
      baseDir,
    );
    await approveDevicePairing(quiet.request.requestId, baseDir);
    expect((await getPairedDevice("device-1", baseDir))?.machineId).toBe(machineId);

    const moved = "b".repeat(64);
    const swapped = await requestDevicePairing(
      { deviceId: "device-1", publicKey: "public-key-1", role: "node", scopes: [], machineId: moved },
      baseDir,
    );
    await approveDevicePairing(swapped.request.requestId, baseDir);
    expect((await getPairedDevice("device-1", baseDir))?.machineId).toBe(moved);
  });

  test("flags a pairing request from a machine that is already paired under another key", async () => {
    // The whole point, and the case that produced it: a clean reinstall on the
    // operator's PC mints a fresh keypair, so the same computer asks to pair a
    // second time and the list grows a second host.example.com (mai, 2026-09-11).
    // The advisory names the row it duplicates. It does NOT retire it: approving
    // this request pairs a second device, and replacing the old one is part 2.
    const machineId = "c".repeat(64);
    const baseDir = await mkdtemp(join(tmpdir(), "easy-device-pairing-"));
    const original = await requestDevicePairing(
      {
        deviceId: "device-old",
        publicKey: "public-key-old",
        displayName: "host.example.com",
        role: "node",
        scopes: [],
        machineId,
      },
      baseDir,
    );
    await approveDevicePairing(original.request.requestId, baseDir);

    const reinstalled = await requestDevicePairing(
      {
        deviceId: "device-new",
        publicKey: "public-key-new",
        displayName: "host.example.com",
        role: "node",
        scopes: [],
        machineId,
      },
      baseDir,
    );
    expect(reinstalled.request.sameMachineAs).toEqual(["device-old"]);

    // The control, and the reason the advisory excludes the key that asked: the
    // ordinary repair pairing, same computer AND same identity, says nothing.
    const repair = await requestDevicePairing(
      { deviceId: "device-old", publicKey: "public-key-old", role: "node", scopes: [], machineId },
      baseDir,
    );
    expect(repair.request.sameMachineAs).toBeUndefined();

    // And a companion that reports no machine id at all is never flagged, however
    // many machines are paired: absent is not a value that matches another absent.
    const silent = await requestDevicePairing(
      { deviceId: "device-quiet", publicKey: "public-key-quiet", role: "node", scopes: [] },
      baseDir,
    );
    expect(silent.request.sameMachineAs).toBeUndefined();

    // A different machine is a different machine, hash for hash.
    const elsewhere = await requestDevicePairing(
      { deviceId: "device-other", publicKey: "public-key-other", role: "node", scopes: [], machineId: "d".repeat(64) },
      baseDir,
    );
    expect(elsewhere.request.sameMachineAs).toBeUndefined();

    // The advisory is the store's reading of the paired list, recomputed on
    // every write: once the row it named is gone, so is the flag.
    await removePairedDevice("device-old", baseDir);
    const refreshed = await requestDevicePairing(
      {
        deviceId: "device-new",
        publicKey: "public-key-new",
        displayName: "host.example.com",
        role: "node",
        scopes: [],
        machineId,
      },
      baseDir,
    );
    expect(refreshed.request.requestId, "the same pending request, refreshed").toBe(reinstalled.request.requestId);
    expect(refreshed.request.sameMachineAs).toBeUndefined();
  });

  test("reads the paired list for a machine without touching the ones that asked", () => {
    const machineId = "e".repeat(64);
    const paired = [
      { deviceId: "device-old", publicKey: "key-old", machineId, createdAtMs: 1, approvedAtMs: 1 },
      { deviceId: "device-same-key", publicKey: "key-new", machineId, createdAtMs: 1, approvedAtMs: 1 },
      {
        deviceId: "device-elsewhere",
        publicKey: "key-far",
        machineId: "f".repeat(64),
        createdAtMs: 1,
        approvedAtMs: 1,
      },
      { deviceId: "device-quiet", publicKey: "key-quiet", createdAtMs: 1, approvedAtMs: 1 },
    ] satisfies PairedDevice[];

    expect(
      findPairedDevicesByMachineId({ paired, machineId, excludePublicKey: "key-new" }).map((d) => d.deviceId),
    ).toEqual(["device-old"]);
    expect(
      findPairedDevicesByMachineId({ paired, machineId, excludeDeviceId: "  device-old  " }).map((d) => d.deviceId),
      "device ids are matched the way the store normalizes them",
    ).toEqual(["device-same-key"]);
    expect(findPairedDevicesByMachineId({ paired, machineId }).map((d) => d.deviceId)).toEqual([
      "device-old",
      "device-same-key",
    ]);
    expect(findPairedDevicesByMachineId({ paired, machineId: undefined }), "no claim, no matches").toEqual([]);
  });

  test("preserves existing token scopes when approving a repair without requested scopes", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "easy-device-pairing-"));
    await setupPairedOperatorDevice(baseDir, ["operator.admin"]);

    const repair = await requestDevicePairing(
      {
        deviceId: "device-1",
        publicKey: "public-key-1",
        role: "operator",
      },
      baseDir,
    );
    await approveDevicePairing(repair.request.requestId, baseDir);

    const paired = await getPairedDevice("device-1", baseDir);
    expect(paired?.scopes).toEqual(["operator.admin"]);
    expect(paired?.approvedScopes).toEqual(["operator.admin"]);
    expect(paired?.tokens?.operator?.scopes).toEqual(["operator.admin", "operator.read", "operator.write"]);
  });

  test("rejects scope escalation when rotating a token and leaves state unchanged", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "easy-device-pairing-"));
    await setupPairedOperatorDevice(baseDir, ["operator.read"]);
    const before = await getPairedDevice("device-1", baseDir);

    const rotated = await rotateDeviceToken({
      deviceId: "device-1",
      role: "operator",
      scopes: ["operator.admin"],
      baseDir,
    });
    expect(rotated).toEqual({ ok: false, reason: "scope-outside-approved-baseline" });

    const after = await getPairedDevice("device-1", baseDir);
    expect(after?.tokens?.operator?.token).toEqual(before?.tokens?.operator?.token);
    expect(after?.tokens?.operator?.scopes).toEqual(["operator.read"]);
    expect(after?.scopes).toEqual(["operator.read"]);
    expect(after?.approvedScopes).toEqual(["operator.read"]);
  });

  test("rejects scope escalation when ensuring a token and leaves state unchanged", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "easy-device-pairing-"));
    await setupPairedOperatorDevice(baseDir, ["operator.read"]);
    const before = await getPairedDevice("device-1", baseDir);

    const ensured = await ensureDeviceToken({
      deviceId: "device-1",
      role: "operator",
      scopes: ["operator.admin"],
      baseDir,
    });
    expect(ensured).toBeNull();

    const after = await getPairedDevice("device-1", baseDir);
    expect(after?.tokens?.operator?.token).toEqual(before?.tokens?.operator?.token);
    expect(after?.tokens?.operator?.scopes).toEqual(["operator.read"]);
    expect(after?.scopes).toEqual(["operator.read"]);
    expect(after?.approvedScopes).toEqual(["operator.read"]);
  });

  test("verifies token and rejects mismatches", async () => {
    const { baseDir, token } = await setupOperatorToken(["operator.read"]);

    const ok = await verifyOperatorToken({
      baseDir,
      token,
      scopes: ["operator.read"],
    });
    expect(ok.ok).toBe(true);

    const mismatch = await verifyOperatorToken({
      baseDir,
      token: "x".repeat(token.length),
      scopes: ["operator.read"],
    });
    expect(mismatch.ok).toBe(false);
    expect(mismatch.reason).toBe("token-mismatch");
  });

  test("rejects persisted tokens whose scopes exceed the approved scope baseline", async () => {
    const { baseDir, token } = await setupOperatorToken(["operator.read"]);
    await overwritePairedOperatorTokenScopes(baseDir, ["operator.admin"]);

    await expect(
      verifyOperatorToken({
        baseDir,
        token,
        scopes: ["operator.admin"],
      }),
    ).resolves.toEqual({ ok: false, reason: "scope-mismatch" });
  });

  test("fails closed when the paired device approval baseline is missing during verification", async () => {
    const { baseDir, token } = await setupOperatorToken(["operator.read"]);
    await clearPairedOperatorApprovalBaseline(baseDir);

    await expect(
      verifyOperatorToken({
        baseDir,
        token,
        scopes: ["operator.read"],
      }),
    ).resolves.toEqual({ ok: false, reason: "scope-mismatch" });
  });

  test("accepts operator.read/operator.write requests with an operator.admin token scope", async () => {
    const { baseDir, token } = await setupOperatorToken(["operator.admin"]);

    const readOk = await verifyOperatorToken({
      baseDir,
      token,
      scopes: ["operator.read"],
    });
    expect(readOk.ok).toBe(true);

    const writeOk = await verifyOperatorToken({
      baseDir,
      token,
      scopes: ["operator.write"],
    });
    expect(writeOk.ok).toBe(true);
  });

  test("accepts custom operator scopes under an operator.admin approval baseline", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "easy-device-pairing-"));
    await setupPairedOperatorDevice(baseDir, ["operator.admin"]);

    const rotated = await rotateDeviceToken({
      deviceId: "device-1",
      role: "operator",
      scopes: ["operator.talk.secrets"],
      baseDir,
    });
    const entry = requireRotatedEntry(rotated);
    expect(entry.scopes).toEqual(["operator.talk.secrets"]);

    await expect(
      verifyOperatorToken({
        baseDir,
        token: requireToken(entry.token),
        scopes: ["operator.talk.secrets"],
      }),
    ).resolves.toEqual({ ok: true });
  });

  test("fails closed when the paired device approval baseline is missing during ensure", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "easy-device-pairing-"));
    await setupPairedOperatorDevice(baseDir, ["operator.admin"]);
    await clearPairedOperatorApprovalBaseline(baseDir);

    await expect(
      ensureDeviceToken({
        deviceId: "device-1",
        role: "operator",
        scopes: ["operator.admin"],
        baseDir,
      }),
    ).resolves.toBeNull();
  });

  test("fails closed when the paired device approval baseline is missing during rotation", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "easy-device-pairing-"));
    await setupPairedOperatorDevice(baseDir, ["operator.admin"]);
    await clearPairedOperatorApprovalBaseline(baseDir);

    await expect(
      rotateDeviceToken({
        deviceId: "device-1",
        role: "operator",
        scopes: ["operator.admin"],
        baseDir,
      }),
    ).resolves.toEqual({ ok: false, reason: "missing-approved-scope-baseline" });
  });

  test("issues and verifies a node token when the pairing recorded no scopes at all", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "easy-device-pairing-"));
    await setupPairedNodeDevice(baseDir);

    // `mergeScopes` collapses the empty list, so the record carries no baseline.
    const paired = await getPairedDevice("device-1", baseDir);
    expect(paired?.approvedScopes).toBeUndefined();
    expect(paired?.scopes).toBeUndefined();

    const ensured = await ensureDeviceToken({
      deviceId: "device-1",
      role: "node",
      scopes: [],
      baseDir,
    });
    expect(ensured?.scopes).toEqual([]);
    const token = requireToken(ensured?.token);
    expect(token).toEqual(paired?.tokens?.node?.token);

    await expect(
      verifyDeviceToken({
        deviceId: "device-1",
        token,
        role: "node",
        scopes: [],
        baseDir,
      }),
    ).resolves.toEqual({ ok: true });
  });

  test("refuses a scope-bearing request from a node device that recorded no scopes", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "easy-device-pairing-"));
    await setupPairedNodeDevice(baseDir);
    const paired = await getPairedDevice("device-1", baseDir);
    const token = requireToken(paired?.tokens?.node?.token);

    await expect(
      ensureDeviceToken({
        deviceId: "device-1",
        role: "node",
        scopes: ["operator.read"],
        baseDir,
      }),
    ).resolves.toBeNull();

    await expect(
      verifyDeviceToken({
        deviceId: "device-1",
        token,
        role: "node",
        scopes: ["operator.read"],
        baseDir,
      }),
    ).resolves.toEqual({ ok: false, reason: "scope-mismatch" });
  });

  test("keeps failing closed for an operator whose approval baseline is missing, even with no scopes requested", async () => {
    const { baseDir, token } = await setupOperatorToken(["operator.read"]);
    await clearPairedOperatorApprovalBaseline(baseDir);
    await overwritePairedOperatorTokenScopes(baseDir, []);

    await expect(
      verifyOperatorToken({
        baseDir,
        token,
        scopes: [],
      }),
    ).resolves.toEqual({ ok: false, reason: "scope-mismatch" });

    await expect(
      ensureDeviceToken({
        deviceId: "device-1",
        role: "operator",
        scopes: [],
        baseDir,
      }),
    ).resolves.toBeNull();
  });

  test("treats multibyte same-length token input as mismatch without throwing", async () => {
    const { baseDir, token } = await setupOperatorToken(["operator.read"]);
    const multibyteToken = "é".repeat(token.length);
    expect(Buffer.from(multibyteToken).length).not.toBe(Buffer.from(token).length);

    await expect(
      verifyOperatorToken({
        baseDir,
        token: multibyteToken,
        scopes: ["operator.read"],
      }),
    ).resolves.toEqual({ ok: false, reason: "token-mismatch" });
  });

  test("removes paired devices by device id", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "easy-device-pairing-"));
    await setupPairedOperatorDevice(baseDir, ["operator.read"]);

    const removed = await removePairedDevice("device-1", baseDir);
    expect(removed).toEqual({ deviceId: "device-1" });
    await expect(getPairedDevice("device-1", baseDir)).resolves.toBeNull();

    await expect(removePairedDevice("device-1", baseDir)).resolves.toBeNull();
  });

  test("clears paired device state without denylisting when revoke is false", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "easy-device-pairing-"));
    await setupPairedOperatorDevice(baseDir, ["operator.read"]);

    await expect(removePairedDevice("device-1", baseDir, { revoke: false })).resolves.toEqual({
      deviceId: "device-1",
    });
    await expect(getPairedDevice("device-1", baseDir)).resolves.toBeNull();
    // The whole point of the parameter: the identity is forgotten, not burned,
    // so the same computer can pair again after a fresh sign-in.
    await expect(isDeviceRevoked("device-1", baseDir)).resolves.toBe(false);
    await expect(removePairedDevice("device-1", baseDir, { revoke: false })).resolves.toBeNull();
  });
});

describe("device revocation denylist", () => {
  test("removePairedDevice denylists the deviceId and persists it", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "easy-device-pairing-"));
    await setupPairedOperatorDevice(baseDir, ["operator.admin"]);

    await expect(isDeviceRevoked("device-1", baseDir)).resolves.toBe(false);

    await expect(removePairedDevice("device-1", baseDir)).resolves.toEqual({
      deviceId: "device-1",
    });

    // Now denylisted: the runtime bootstrap auto-approve must refuse a re-pair.
    await expect(isDeviceRevoked("device-1", baseDir)).resolves.toBe(true);

    // Persisted to devices/revoked.json (so it survives a fresh load / restart).
    const { revokedPath } = resolvePairingPaths(baseDir, "devices");
    const revoked = JSON.parse(await readFile(revokedPath, "utf-8")) as string[];
    expect(revoked).toContain("device-1");
  });

  test("revokeDeviceToken denylists the deviceId", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "easy-device-pairing-"));
    await setupPairedOperatorDevice(baseDir, ["operator.admin"]);

    await expect(isDeviceRevoked("device-1", baseDir)).resolves.toBe(false);
    const revoked = await revokeDeviceToken({ deviceId: "device-1", role: "operator", baseDir });
    expect(revoked?.revokedAtMs).toBeTypeOf("number");
    await expect(isDeviceRevoked("device-1", baseDir)).resolves.toBe(true);
  });

  test("an unknown or empty deviceId is never revoked", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "easy-device-pairing-"));
    await expect(isDeviceRevoked("never-seen", baseDir)).resolves.toBe(false);
    await expect(isDeviceRevoked("", baseDir)).resolves.toBe(false);
  });
});
