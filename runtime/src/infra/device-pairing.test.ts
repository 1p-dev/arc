import fs, { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { issueDeviceBootstrapToken, verifyDeviceBootstrapToken } from "./device-bootstrap.js";
import {
  approveDevicePairing,
  DEVICE_LABEL_MAX_CHARS,
  ensureDeviceToken,
  ensureUniquePairedDeviceNames,
  forgetStaleDevices,
  getPairedDevice,
  getPendingDevicePairing,
  isDeviceRevoked,
  isPairedDeviceStale,
  listDevicePairing,
  markDevicePairingConnected,
  markDevicePairingDisconnected,
  normalizeDeviceLabel,
  removePairedDevice,
  findPairedDevicesByMachineId,
  requestDevicePairing,
  revokeDeviceToken,
  rotateDeviceToken,
  setPairedDeviceLabel,
  STALE_AFTER_DAYS,
  updatePairedDeviceMetadata,
  verifyDeviceToken,
  type ApproveDevicePairingOptions,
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
  const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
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
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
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
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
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
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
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
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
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
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await setupPairedOperatorDevice(baseDir, ["operator.admin"]);

    const paired = await getPairedDevice("device-1", baseDir);
    const token = requireToken(paired?.tokens?.operator?.token);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(token, "base64url")).toHaveLength(32);
  });

  test("allows down-scoping from admin and preserves approved scope baseline", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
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
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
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
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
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
    // second time and the list grows a second WORKSTATION1 (mai, 2026-09-11).
    // The advisory names the row it duplicates. It does NOT retire it: approving
    // this request pairs a second device, and replacing the old one is part 2.
    const machineId = "c".repeat(64);
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    const original = await requestDevicePairing(
      {
        deviceId: "device-old",
        publicKey: "public-key-old",
        displayName: "WORKSTATION1",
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
        displayName: "WORKSTATION1",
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
        displayName: "WORKSTATION1",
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
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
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
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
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
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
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
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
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
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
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
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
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
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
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

  test("rotates a node token when the pairing recorded no scopes at all, and the old one stops working", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await setupPairedNodeDevice(baseDir);
    const before = requireToken((await getPairedDevice("device-1", baseDir))?.tokens?.node?.token);

    const rotated = await rotateDeviceToken({ deviceId: "device-1", role: "node", baseDir });
    expect(rotated.ok).toBe(true);
    const after = requireToken((await getPairedDevice("device-1", baseDir))?.tokens?.node?.token);
    expect(after).not.toBe(before);
    await expect(
      verifyDeviceToken({ deviceId: "device-1", token: before, role: "node", scopes: [], baseDir }),
    ).resolves.toMatchObject({ ok: false });
    await expect(
      verifyDeviceToken({ deviceId: "device-1", token: after, role: "node", scopes: [], baseDir }),
    ).resolves.toEqual({ ok: true });
    // Still no scope on such a record.
    await expect(
      rotateDeviceToken({ deviceId: "device-1", role: "node", scopes: ["operator.read"], baseDir }),
    ).resolves.toEqual({ ok: false, reason: "scope-outside-approved-baseline" });
  });

  test("refuses a scope-bearing request from a node device that recorded no scopes", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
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
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await setupPairedOperatorDevice(baseDir, ["operator.read"]);

    const removed = await removePairedDevice("device-1", baseDir);
    expect(removed).toEqual({ deviceId: "device-1" });
    await expect(getPairedDevice("device-1", baseDir)).resolves.toBeNull();

    await expect(removePairedDevice("device-1", baseDir)).resolves.toBeNull();
  });

  test("clears paired device state without denylisting when revoke is false", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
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
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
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
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await setupPairedOperatorDevice(baseDir, ["operator.admin"]);

    await expect(isDeviceRevoked("device-1", baseDir)).resolves.toBe(false);
    const revoked = await revokeDeviceToken({ deviceId: "device-1", role: "operator", baseDir });
    expect(revoked?.revokedAtMs).toBeTypeOf("number");
    await expect(isDeviceRevoked("device-1", baseDir)).resolves.toBe(true);
  });

  test("revokeDeviceToken invalidates all roles and prevents token re-issuance or rotation", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    const first = await requestDevicePairing(
      {
        deviceId: "dual-role-device",
        publicKey: "dual-role-pub",
        role: "operator",
        scopes: ["operator.read"],
      },
      baseDir,
    );
    await approveDevicePairing(first.request.requestId, baseDir);
    const second = await requestDevicePairing(
      {
        deviceId: "dual-role-device",
        publicKey: "dual-role-pub",
        role: "node",
        scopes: [],
      },
      baseDir,
    );
    await approveDevicePairing(second.request.requestId, baseDir);

    const pairedBefore = await getPairedDevice("dual-role-device", baseDir);
    const operatorCred = pairedBefore?.tokens?.operator?.token ?? "";
    const nodeCred = pairedBefore?.tokens?.node?.token ?? "";
    expect(operatorCred).toBeTruthy();
    expect(nodeCred).toBeTruthy();

    await revokeDeviceToken({ deviceId: "dual-role-device", role: "operator", baseDir });

    await expect(
      verifyDeviceToken({
        deviceId: "dual-role-device",
        token: operatorCred,
        role: "operator",
        scopes: ["operator.read"],
        baseDir,
      }),
    ).resolves.toMatchObject({ ok: false });
    await expect(
      verifyDeviceToken({
        deviceId: "dual-role-device",
        token: nodeCred,
        role: "node",
        scopes: [],
        baseDir,
      }),
    ).resolves.toMatchObject({ ok: false });
    await expect(
      ensureDeviceToken({
        deviceId: "dual-role-device",
        role: "operator",
        scopes: ["operator.read"],
        baseDir,
      }),
    ).resolves.toBeNull();
    await expect(
      rotateDeviceToken({
        deviceId: "dual-role-device",
        role: "operator",
        baseDir,
      }),
    ).resolves.toEqual({ ok: false, reason: "device-revoked" });
  });

  test("revokeDeviceToken clears pending requests and approveDevicePairing refuses revoked devices", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await setupPairedOperatorDevice(baseDir, ["operator.read"]);

    const upgrade = await requestDevicePairing(
      {
        deviceId: "device-1",
        publicKey: "pub-1",
        role: "operator",
        scopes: ["operator.admin"],
      },
      baseDir,
    );
    await revokeDeviceToken({ deviceId: "device-1", role: "operator", baseDir });
    const afterRevoke = await listDevicePairing(baseDir);
    expect(afterRevoke.pending.some((entry) => entry.deviceId === "device-1")).toBe(false);

    const lateReq = await requestDevicePairing(
      {
        deviceId: "device-1",
        publicKey: "pub-1",
        role: "operator",
        scopes: ["operator.read"],
      },
      baseDir,
    );
    await expect(approveDevicePairing(lateReq.request.requestId, baseDir)).resolves.toBeNull();
    const afterAttempt = await listDevicePairing(baseDir);
    expect(afterAttempt.pending.some((entry) => entry.requestId === upgrade.request.requestId)).toBe(false);
    expect(afterAttempt.pending.some((entry) => entry.requestId === lateReq.request.requestId)).toBe(false);
  });

  test("an unknown or empty deviceId is never revoked", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await expect(isDeviceRevoked("never-seen", baseDir)).resolves.toBe(false);
    await expect(isDeviceRevoked("", baseDir)).resolves.toBe(false);
  });
});

/**
 * The Devices round of 2026-09-12: a paired record that knows when it was last
 * seen, a name the operator chose, and an approval that retires the keys the
 * same computer lost to a reinstall.
 */
describe("device last-seen stamps", () => {
  test("records a connect and a disconnect on the paired record", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await setupPairedNodeDevice(baseDir);

    const fresh = await getPairedDevice("device-1", baseDir);
    expect(fresh?.lastConnectedAtMs).toBeUndefined();
    expect(fresh?.lastDisconnectedAtMs).toBeUndefined();

    await markDevicePairingConnected("device-1", 1_000, baseDir);
    await markDevicePairingDisconnected("device-1", 2_000, baseDir);

    const seen = await getPairedDevice("device-1", baseDir);
    expect(seen?.lastConnectedAtMs).toBe(1_000);
    expect(seen?.lastDisconnectedAtMs).toBe(2_000);
  });

  test("says nothing about a device that is not paired", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await expect(markDevicePairingConnected("never-paired", 1_000, baseDir)).resolves.toBeNull();
    await expect(markDevicePairingDisconnected("never-paired", 1_000, baseDir)).resolves.toBeNull();
  });

  test("a re-approval keeps the stamps and the label the record already had", async () => {
    // A repair pairing is the same computer proving itself again, not a new
    // one: losing its name and its history there would be a regression the
    // operator sees as "it forgot my computer".
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await setupPairedNodeDevice(baseDir);
    await setPairedDeviceLabel("device-1", "Studio PC", baseDir);
    await markDevicePairingConnected("device-1", 1_000, baseDir);

    const again = await requestDevicePairing(
      { deviceId: "device-1", publicKey: "public-key-1", role: "node", scopes: [] },
      baseDir,
    );
    await approveDevicePairing(again.request.requestId, baseDir);

    const paired = await getPairedDevice("device-1", baseDir);
    expect(paired?.label).toBe("Studio PC");
    expect(paired?.lastConnectedAtMs).toBe(1_000);
  });
});

describe("isPairedDeviceStale", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const NOW = 100 * DAY_MS;

  test("a connected device is never stale, however old its stamps", () => {
    expect(
      isPairedDeviceStale({
        device: { createdAtMs: 0, lastConnectedAtMs: 0 },
        connected: true,
        now: NOW,
      }),
    ).toBe(false);
  });

  test("counts from the last connect, not from when it was paired", () => {
    // A computer paired in May and used yesterday is not stale, and reading
    // approvedAtMs instead of this stamp is exactly how it would read as one.
    expect(
      isPairedDeviceStale({
        device: { createdAtMs: 0, lastConnectedAtMs: NOW - DAY_MS },
        connected: false,
        now: NOW,
      }),
    ).toBe(false);
  });

  test("is exact at the boundary", () => {
    const device = { createdAtMs: 0, lastConnectedAtMs: NOW - STALE_AFTER_DAYS * DAY_MS };
    expect(isPairedDeviceStale({ device, connected: false, now: NOW })).toBe(false);
    expect(isPairedDeviceStale({ device, connected: false, now: NOW + 1 })).toBe(true);
  });

  test("falls back to the pairing date for a device that never connected", () => {
    // The half-finished pairing: approved once and never used since.
    expect(
      isPairedDeviceStale({
        device: { createdAtMs: NOW - (STALE_AFTER_DAYS + 1) * DAY_MS },
        connected: false,
        now: NOW,
      }),
    ).toBe(true);
    expect(
      isPairedDeviceStale({
        device: { createdAtMs: NOW - DAY_MS },
        connected: false,
        now: NOW,
      }),
    ).toBe(false);
  });
});

describe("device labels", () => {
  test("normalizeDeviceLabel takes a name, collapses its whitespace and trims it", () => {
    expect(normalizeDeviceLabel("  Studio   PC  ")).toEqual({ ok: true, label: "Studio PC" });
  });

  test("normalizeDeviceLabel reads empty and whitespace as a clear", () => {
    expect(normalizeDeviceLabel("")).toEqual({ ok: true, label: undefined });
    expect(normalizeDeviceLabel("   \t ")).toEqual({ ok: true, label: undefined });
    expect(normalizeDeviceLabel(undefined)).toEqual({ ok: true, label: undefined });
  });

  test("normalizeDeviceLabel refuses more than DEVICE_LABEL_MAX_CHARS", () => {
    expect(normalizeDeviceLabel("x".repeat(DEVICE_LABEL_MAX_CHARS))).toEqual({
      ok: true,
      label: "x".repeat(DEVICE_LABEL_MAX_CHARS),
    });
    const tooLong = normalizeDeviceLabel("x".repeat(DEVICE_LABEL_MAX_CHARS + 1));
    expect(tooLong.ok).toBe(false);
    expect(tooLong.ok === false ? tooLong.reason : "").toContain(String(DEVICE_LABEL_MAX_CHARS));
  });

  test("normalizeDeviceLabel refuses a label that is not a string", () => {
    expect(normalizeDeviceLabel(42).ok).toBe(false);
  });

  test("setPairedDeviceLabel stores the name and clears it again", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await setupPairedNodeDevice(baseDir);

    await expect(setPairedDeviceLabel("device-1", "Studio PC", baseDir)).resolves.toEqual({
      status: "renamed",
      deviceId: "device-1",
      label: "Studio PC",
    });
    await expect(getPairedDevice("device-1", baseDir)).resolves.toMatchObject({ label: "Studio PC" });

    await setPairedDeviceLabel("device-1", undefined, baseDir);
    const cleared = await getPairedDevice("device-1", baseDir);
    expect(cleared?.label).toBeUndefined();
    // The machine's own name is untouched by any of it.
    expect(cleared?.deviceId).toBe("device-1");
  });

  test("setPairedDeviceLabel answers null for a device that is not paired", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await expect(setPairedDeviceLabel("never-paired", "Studio PC", baseDir)).resolves.toBeNull();
  });
});

/**
 * Approving the reinstall, which is the whole point of the machine id.
 *
 * Same computer, new keypair: the request carries `sameMachineAs`, and approving
 * it is meant to leave ONE row rather than two.
 */
describe("approveDevicePairing replace", () => {
  const MACHINE_ID = "a".repeat(64);

  async function pairOriginalComputer(baseDir: string) {
    const first = await requestDevicePairing(
      {
        deviceId: "old-device",
        publicKey: "old-public-key",
        displayName: "WORKSTATION1",
        machineId: MACHINE_ID,
        role: "node",
        scopes: [],
      },
      baseDir,
    );
    await approveDevicePairing(first.request.requestId, baseDir);
  }

  async function requestReinstall(baseDir: string) {
    return await requestDevicePairing(
      {
        deviceId: "new-device",
        publicKey: "new-public-key",
        displayName: "WORKSTATION1",
        machineId: MACHINE_ID,
        role: "node",
        scopes: [],
      },
      baseDir,
    );
  }

  test("retires the old row, revokes it, and carries its label across", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await pairOriginalComputer(baseDir);
    await setPairedDeviceLabel("old-device", "Studio PC", baseDir);

    const reinstall = await requestReinstall(baseDir);
    expect(reinstall.request.sameMachineAs).toEqual(["old-device"]);

    const approved = await approveDevicePairing(reinstall.request.requestId, { callerScopes: [] }, baseDir);
    expect(approved?.status).toBe("approved");
    expect(approved?.status === "approved" ? approved.replaced : []).toEqual(["old-device"]);

    const list = await listDevicePairing(baseDir);
    expect(list.paired.map((device) => device.deviceId)).toEqual(["new-device"]);
    // The name belongs to the computer, not to the keypair the reinstall ate.
    expect(list.paired[0]?.label).toBe("Studio PC");
    // Revoked, not forgotten: the old key is dead and must never come back.
    await expect(isDeviceRevoked("old-device", baseDir)).resolves.toBe(true);
  });

  test("leaves the old row alone when the caller says replace: false", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await pairOriginalComputer(baseDir);
    const reinstall = await requestReinstall(baseDir);

    const approved = await approveDevicePairing(
      reinstall.request.requestId,
      { callerScopes: [], replace: false },
      baseDir,
    );
    expect(approved?.status === "approved" ? approved.replaced : ["unexpected"]).toEqual([]);

    const list = await listDevicePairing(baseDir);
    expect(list.paired.map((device) => device.deviceId).toSorted()).toEqual(["new-device", "old-device"]);
    await expect(isDeviceRevoked("old-device", baseDir)).resolves.toBe(false);
  });

  test("keeps the new device's own label rather than the retired one's", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await pairOriginalComputer(baseDir);
    await setPairedDeviceLabel("old-device", "Old name", baseDir);
    // The new identity has already been named, so there is nothing to carry.
    const first = await requestReinstall(baseDir);
    await approveDevicePairing(first.request.requestId, { callerScopes: [], replace: false }, baseDir);
    await setPairedDeviceLabel("new-device", "New name", baseDir);
    await removePairedDevice("new-device", baseDir, { revoke: false });
    await pairOriginalComputer(baseDir);
    await setPairedDeviceLabel("old-device", "Old name", baseDir);

    const second = await requestDevicePairing(
      {
        deviceId: "new-device-2",
        publicKey: "new-public-key-2",
        displayName: "WORKSTATION1",
        machineId: MACHINE_ID,
        role: "node",
        scopes: [],
      },
      baseDir,
    );
    const approved = await approveDevicePairing(second.request.requestId, { callerScopes: [] }, baseDir);
    expect(approved?.status === "approved" ? approved.replaced : []).toEqual(["old-device"]);
    await expect(getPairedDevice("new-device-2", baseDir)).resolves.toMatchObject({ label: "Old name" });
  });

  test("replaces nothing when the request names no other machine", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    const request = await requestDevicePairing(
      { deviceId: "lone-device", publicKey: "lone-public-key", role: "node", scopes: [] },
      baseDir,
    );
    const approved = await approveDevicePairing(request.request.requestId, { callerScopes: [] }, baseDir);
    expect(approved?.status === "approved" ? approved.replaced : ["unexpected"]).toEqual([]);
  });

  test("clears the retired device's own pending requests", async () => {
    // Its dead key may still be knocking; nothing should be left to approve.
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await pairOriginalComputer(baseDir);
    const oldKnocking = await requestDevicePairing(
      {
        deviceId: "old-device",
        publicKey: "old-public-key",
        machineId: MACHINE_ID,
        role: "operator",
        scopes: ["operator.admin"],
      },
      baseDir,
    );
    const reinstall = await requestReinstall(baseDir);
    await approveDevicePairing(reinstall.request.requestId, { callerScopes: ["operator.admin"] }, baseDir);

    await expect(getPendingDevicePairing(oldKnocking.request.requestId, baseDir)).resolves.toBeNull();
  });

  // Servers cloned from one image share /etc/machine-id. The first clone is
  // connected when the second signs in, and its key is alive: it is a second
  // computer, not a reinstall's dead row (Sidekick plan, decided 2026-11-12).
  test("never retires a row whose device is connected right now: that is a clone", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await pairOriginalComputer(baseDir);
    const clone = await requestReinstall(baseDir);
    expect(clone.request.sameMachineAs).toEqual(["old-device"]);

    const approved = await approveDevicePairing(
      clone.request.requestId,
      { connectedDeviceIds: new Set(["old-device"]) },
      baseDir,
    );
    expect(approved?.status === "approved" ? approved.replaced : ["unexpected"]).toEqual([]);

    const list = await listDevicePairing(baseDir);
    expect(list.paired.map((device) => device.deviceId).toSorted()).toEqual(["new-device", "old-device"]);
    await expect(isDeviceRevoked("old-device", baseDir)).resolves.toBe(false);
  });

  test("still retires a row whose device is not connected, beside one that is", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await pairOriginalComputer(baseDir);
    const live = await requestDevicePairing(
      {
        deviceId: "live-clone",
        publicKey: "live-clone-public-key",
        displayName: "web-01",
        machineId: MACHINE_ID,
        role: "node",
        scopes: [],
      },
      baseDir,
    );
    await approveDevicePairing(live.request.requestId, { connectedDeviceIds: new Set(["old-device"]) }, baseDir);
    const next = await requestReinstall(baseDir);
    expect(next.request.sameMachineAs?.toSorted()).toEqual(["live-clone", "old-device"]);

    // The old row's device went away; the live clone is connected.
    const approved = await approveDevicePairing(
      next.request.requestId,
      { connectedDeviceIds: new Set(["live-clone", "some-browser"]) },
      baseDir,
    );
    expect(approved?.status === "approved" ? approved.replaced : ["unexpected"]).toEqual(["old-device"]);

    const list = await listDevicePairing(baseDir);
    expect(list.paired.map((device) => device.deviceId).toSorted()).toEqual(["live-clone", "new-device"]);
    await expect(isDeviceRevoked("old-device", baseDir)).resolves.toBe(true);
    await expect(isDeviceRevoked("live-clone", baseDir)).resolves.toBe(false);
  });

  // The automatic approval has no one looking at the Devices page, and a row
  // that is not connected may be a clone that is only rebooting. Denylisting it
  // would refuse its device id at every later sign-in, for good (Sidekick plan,
  // security review 2026-11-12, finding 3).
  test("retires a replaced row without denylisting it, so its device can pair again", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await pairOriginalComputer(baseDir);
    const next = await requestReinstall(baseDir);

    const approved = await approveDevicePairing(next.request.requestId, { forgetReplaced: true }, baseDir);
    expect(approved?.status === "approved" ? approved.replaced : ["unexpected"]).toEqual(["old-device"]);
    const list = await listDevicePairing(baseDir);
    expect(list.paired.map((device) => device.deviceId)).toEqual(["new-device"]);
    await expect(isDeviceRevoked("old-device", baseDir)).resolves.toBe(false);

    // It knocks again, is flagged as the same machine as the one that is now
    // connected, and is approved beside it.
    const again = await requestDevicePairing(
      {
        deviceId: "old-device",
        publicKey: "old-public-key",
        displayName: "WORKSTATION1",
        machineId: MACHINE_ID,
        role: "node",
        scopes: [],
      },
      baseDir,
    );
    const repaired = await approveDevicePairing(
      again.request.requestId,
      { forgetReplaced: true, connectedDeviceIds: new Set(["new-device"]) },
      baseDir,
    );
    expect(repaired?.status).toBe("approved");
    const relisted = await listDevicePairing(baseDir);
    expect(relisted.paired.map((device) => device.deviceId).toSorted()).toEqual(["new-device", "old-device"]);
  });

  test("keeps denylisting what an approval without it replaces", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await pairOriginalComputer(baseDir);
    const next = await requestReinstall(baseDir);

    await approveDevicePairing(next.request.requestId, {}, baseDir);
    await expect(isDeviceRevoked("old-device", baseDir)).resolves.toBe(true);
  });
});

/**
 * The name an operator gave a computer follows it across a reinstall, and
 * nothing else. A machine id is the device's own claim, so a claim of another
 * role or platform is not the computer the name was given to, and servers cloned
 * from one image share a machine id: a Linux server keeps its own name, which
 * defaults to its hostname (Sidekick plan, decided 2026-11-12).
 */
describe("approveDevicePairing and the name of the row it retires", () => {
  const MACHINE_ID = "d".repeat(64);

  type Knock = { deviceId: string; platform?: string; role?: string; displayName?: string; deviceFamily?: string };

  async function knock(baseDir: string, device: Knock) {
    return await requestDevicePairing(
      {
        deviceId: device.deviceId,
        publicKey: `${device.deviceId}-public-key`,
        displayName: device.displayName ?? "WORKSTATION1",
        machineId: MACHINE_ID,
        role: device.role ?? "node",
        scopes: [],
        ...(device.platform ? { platform: device.platform } : {}),
        ...(device.deviceFamily ? { deviceFamily: device.deviceFamily } : {}),
      },
      baseDir,
    );
  }

  /** A computer paired and named by its operator, then one claiming its machine id. */
  async function approveReplacement(
    baseDir: string,
    old: Knock,
    next: Knock,
    options: { forgetReplaced?: boolean } = {},
  ) {
    const first = await knock(baseDir, old);
    await approveDevicePairing(first.request.requestId, baseDir);
    await setPairedDeviceLabel(old.deviceId, "Studio PC", baseDir);
    const second = await knock(baseDir, next);
    expect(second.request.sameMachineAs).toEqual([old.deviceId]);
    const approved = await approveDevicePairing(second.request.requestId, options, baseDir);
    if (approved?.status !== "approved") {
      throw new Error("expected the replacement to be approved");
    }
    expect(approved.replaced).toEqual([old.deviceId]);
    return approved.device;
  }

  test.each([
    ["by the operator", {}],
    ["automatically", { forgetReplaced: true }],
  ])("carries the name across a reinstall on the same platform and role, %s", async (_who, options) => {
    for (const [oldPlatform, newPlatform] of [
      ["windows", "windows"],
      ["darwin", "darwin"],
      // The same computer, as an older and a newer build name it.
      ["win32", "windows"],
    ]) {
      const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
      const device = await approveReplacement(
        baseDir,
        { deviceId: "old-device", platform: oldPlatform },
        { deviceId: "new-device", platform: newPlatform },
        options,
      );
      expect(device.label, `${oldPlatform} to ${newPlatform}`).toBe("Studio PC");
    }
  });

  test.each([
    ["by the operator", {}],
    ["automatically", { forgetReplaced: true }],
  ])("never carries a name on Linux, where clones share a machine id, %s", async (_who, options) => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    const device = await approveReplacement(
      baseDir,
      { deviceId: "web-01-key", platform: "linux", displayName: "web-01" },
      { deviceId: "web-02-key", platform: "linux", displayName: "web-02" },
      options,
    );
    // The new server is called what it calls itself.
    expect(device.label).toBeUndefined();
    expect(device.displayName).toBe("web-02");
    expect((await getPairedDevice("web-02-key", baseDir))?.label).toBeUndefined();
  });

  test("carries the name when the row holds more than one role and the replacement has one of them", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    // Paired as a node, then approved as an operator too: `role` is the last
    // and `roles` holds both.
    const asNode = await knock(baseDir, { deviceId: "old-device", platform: "windows", role: "node" });
    await approveDevicePairing(asNode.request.requestId, baseDir);
    const asOperator = await knock(baseDir, { deviceId: "old-device", platform: "windows", role: "operator" });
    await approveDevicePairing(asOperator.request.requestId, baseDir);
    expect((await getPairedDevice("old-device", baseDir))?.roles?.toSorted()).toEqual(["node", "operator"]);
    await setPairedDeviceLabel("old-device", "Studio PC", baseDir);

    const reinstall = await knock(baseDir, { deviceId: "new-device", platform: "windows", role: "node" });
    expect(reinstall.request.sameMachineAs).toEqual(["old-device"]);
    const approved = await approveDevicePairing(reinstall.request.requestId, { forgetReplaced: true }, baseDir);
    expect(approved?.status === "approved" ? approved.device.label : "unexpected").toBe("Studio PC");
  });

  test("never carries a name to a Linux machine that took the id of a Windows one", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    const device = await approveReplacement(
      baseDir,
      { deviceId: "old-device", platform: "windows" },
      { deviceId: "new-device", platform: "linux" },
      { forgetReplaced: true },
    );
    expect(device.label).toBeUndefined();
  });

  test("does not carry a name to a claim of another role", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    const device = await approveReplacement(
      baseDir,
      { deviceId: "old-device", platform: "windows", role: "node" },
      { deviceId: "new-device", platform: "windows", role: "operator" },
      { forgetReplaced: true },
    );
    expect(device.label).toBeUndefined();
  });

  test("does not carry a name to a claim of another platform", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    const device = await approveReplacement(
      baseDir,
      { deviceId: "old-device", platform: "windows" },
      { deviceId: "new-device", platform: "darwin" },
      { forgetReplaced: true },
    );
    expect(device.label).toBeUndefined();
  });

  test("does not carry a name to a claim that names a platform when the row named none", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    const device = await approveReplacement(
      baseDir,
      { deviceId: "old-device" },
      { deviceId: "new-device", platform: "windows" },
      { forgetReplaced: true },
    );
    expect(device.label).toBeUndefined();
  });

  test("still retires the row it declines to name", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await approveReplacement(
      baseDir,
      { deviceId: "old-device", platform: "windows" },
      { deviceId: "new-device", platform: "darwin" },
      { forgetReplaced: true },
    );
    const list = await listDevicePairing(baseDir);
    expect(list.paired.map((device) => device.deviceId)).toEqual(["new-device"]);
  });
});

describe("forgetStaleDevices", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;

  async function pairComputer(baseDir: string, deviceId: string) {
    const request = await requestDevicePairing(
      { deviceId, publicKey: `${deviceId}-key`, role: "node", scopes: [] },
      baseDir,
    );
    await approveDevicePairing(request.request.requestId, baseDir);
  }

  test("forgets the stale rows and nothing else, and never revokes them", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await pairComputer(baseDir, "stale-device");
    await pairComputer(baseDir, "recent-device");
    const now = Date.now();
    await markDevicePairingConnected("stale-device", now - (STALE_AFTER_DAYS + 1) * DAY_MS, baseDir);
    await markDevicePairingConnected("recent-device", now - DAY_MS, baseDir);

    await expect(forgetStaleDevices({ connectedDeviceIds: [], now, baseDir })).resolves.toEqual({
      forgotten: ["stale-device"],
    });

    const list = await listDevicePairing(baseDir);
    expect(list.paired.map((device) => device.deviceId)).toEqual(["recent-device"]);
    // Forgotten, not revoked: this computer may come back tomorrow under the
    // identity it still holds, and it must be allowed to.
    await expect(isDeviceRevoked("stale-device", baseDir)).resolves.toBe(false);
  });

  test("never touches a computer that is connected right now", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await pairComputer(baseDir, "connected-device");
    const now = Date.now();
    await markDevicePairingConnected("connected-device", now - (STALE_AFTER_DAYS + 1) * DAY_MS, baseDir);

    await expect(forgetStaleDevices({ connectedDeviceIds: ["connected-device"], now, baseDir })).resolves.toEqual({
      forgotten: [],
    });
    await expect(getPairedDevice("connected-device", baseDir)).resolves.toMatchObject({
      deviceId: "connected-device",
    });
  });

  test("never touches a protected identity, however long it has been away", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await pairComputer(baseDir, "reserved-device");
    const now = Date.now();
    await markDevicePairingConnected("reserved-device", now - 365 * DAY_MS, baseDir);

    await expect(
      forgetStaleDevices({ connectedDeviceIds: [], protectedDeviceIds: ["reserved-device"], now, baseDir }),
    ).resolves.toEqual({ forgotten: [] });
    await expect(getPairedDevice("reserved-device", baseDir)).resolves.not.toBeNull();
  });
});

/**
 * Forget versus revoke, proved on the reconnect rather than on the flag.
 *
 * This is the whole reason the two verbs exist: a forgotten computer must be
 * able to knock again under the identity it still holds, and a revoked one must
 * not (operator finding 2026-09-06, contract item 6 of 2026-09-12).
 */
describe("a forgotten device that comes back", () => {
  test("raises an ordinary pairing request under its existing identity", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await setupPairedNodeDevice(baseDir);
    await removePairedDevice("device-1", baseDir, { revoke: false });

    await expect(isDeviceRevoked("device-1", baseDir)).resolves.toBe(false);

    const again = await requestDevicePairing(
      { deviceId: "device-1", publicKey: "public-key-1", role: "node", scopes: [] },
      baseDir,
    );
    expect(again.status).toBe("pending");
    // A fresh pairing, not a repair: the record it would repair is gone.
    expect(again.request.isRepair).toBe(false);
    expect(again.request.deviceId).toBe("device-1");

    const approved = await approveDevicePairing(again.request.requestId, baseDir);
    expect(approved?.device.deviceId).toBe("device-1");
  });

  test("a revoked one is refused instead", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await setupPairedNodeDevice(baseDir);
    await removePairedDevice("device-1", baseDir, { revoke: true });

    // The connect path reads this and answers DEVICE_REVOKED rather than
    // opening a pairing request (gateway/server/ws-connection/message-handler.ts).
    await expect(isDeviceRevoked("device-1", baseDir)).resolves.toBe(true);
  });
});

/**
 * No two paired devices show one name, so the name on a standing line is always
 * enough to name a browser with `node` (operator ruling 2026-11-17), and the
 * device in use keeps the plain one while duplicates nobody uses take the
 * numbers (operator ruling 2026-11-18). A name moves only off a device that is
 * not connected and is stale, so two live computers never swap names, and a
 * name given by hand is never renamed.
 */
describe("paired devices have names of their own", () => {
  async function pairBrowser(
    baseDir: string,
    deviceId: string,
    displayName = "Brave on Windows",
    options: { connected?: string[]; role?: string } = {},
  ) {
    const request = await requestDevicePairing(
      {
        deviceId,
        publicKey: `${deviceId}-public-key`,
        displayName,
        platform: "win32",
        role: options.role ?? "node",
        scopes: [],
      },
      baseDir,
    );
    const approved = await approveDevicePairing(
      request.request.requestId,
      options.connected ? { connectedDeviceIds: new Set(options.connected) } : {},
      baseDir,
    );
    if (approved?.status !== "approved") {
      throw new Error("expected the browser to be approved");
    }
    return approved.device;
  }

  async function shownNames(baseDir: string) {
    const list = await listDevicePairing(baseDir);
    return Object.fromEntries(list.paired.map((device) => [device.deviceId, device.label ?? device.displayName]));
  }

  const DAY = 24 * 60 * 60 * 1000;
  const connected = (...ids: string[]) => ({ connectedDeviceIds: new Set(ids) });

  async function writePaired(baseDir: string, rows: Record<string, PairedDevice>) {
    const { pairedPath } = resolvePairingPaths(baseDir, "devices");
    await mkdir(dirname(pairedPath), { recursive: true });
    await writeFile(pairedPath, JSON.stringify(rows));
    return pairedPath;
  }

  test("a device pairing under a name a stale device shows takes it, and the stale one is numbered", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await pairBrowser(baseDir, "brave-1");
    await markDevicePairingConnected("brave-1", Date.now() - (STALE_AFTER_DAYS + 1) * DAY, baseDir);

    const second = await pairBrowser(baseDir, "brave-2", "Brave on Windows", { connected: [] });

    expect(second.label).toBeUndefined();
    expect(await shownNames(baseDir)).toEqual({ "brave-1": "Brave on Windows (2)", "brave-2": "Brave on Windows" });
    expect((await getPairedDevice("brave-1", baseDir))?.labelNumbered).toBe(true);
  });

  // A second computer that is asleep is not a dead row: moving its name would
  // send what an agent meant for one computer to the other.
  test("a device pairing beside one seen lately, or with no connection table, is numbered", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await pairBrowser(baseDir, "brave-1");
    await markDevicePairingConnected("brave-1", Date.now() - DAY, baseDir);

    await pairBrowser(baseDir, "brave-2", "Brave on Windows", { connected: [] });
    await markDevicePairingConnected("brave-1", Date.now() - (STALE_AFTER_DAYS + 1) * DAY, baseDir);
    await pairBrowser(baseDir, "brave-3", "brave on windows");

    expect(await shownNames(baseDir)).toEqual({
      "brave-1": "Brave on Windows",
      "brave-2": "Brave on Windows (2)",
      "brave-3": "brave on windows (3)",
    });
  });

  test("a device connected right now keeps its name, and the one pairing is numbered", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await pairBrowser(baseDir, "brave-1");

    const second = await pairBrowser(baseDir, "brave-2", "Brave on Windows", { connected: ["brave-1"] });

    expect(second).toMatchObject({ label: "Brave on Windows (2)", labelNumbered: true });
    expect(await shownNames(baseDir)).toEqual({ "brave-1": "Brave on Windows", "brave-2": "Brave on Windows (2)" });
  });

  // A browser holds its sign-in and its extension under one name, and the
  // sign-in reconnects on every page load; the extension is what `node` names.
  test("a Sidekick browser takes the name from a browser sign-in even while it is connected, and never gives it to one", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await pairBrowser(baseDir, "sign-in", "Brave on Windows", { role: "operator" });

    await pairBrowser(baseDir, "extension", "Brave on Windows", { connected: ["sign-in"] });
    await pairBrowser(baseDir, "sign-in-2", "Brave on Windows", { role: "operator", connected: [] });

    expect(await shownNames(baseDir)).toEqual({
      "sign-in": "Brave on Windows (2)",
      extension: "Brave on Windows",
      "sign-in-2": "Brave on Windows (3)",
    });
  });

  test("never takes a name given by hand, or the runtime's own device's", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await pairBrowser(baseDir, "chrome-1", "Chrome on Windows");
    await setPairedDeviceLabel("chrome-1", "Brave on Windows", baseDir);
    const request = await requestDevicePairing(
      {
        deviceId: "internal",
        publicKey: "internal-key",
        displayName: "Internal",
        clientId: "gateway-client",
        role: "operator",
        scopes: [],
      },
      baseDir,
    );
    await approveDevicePairing(request.request.requestId, baseDir);

    await pairBrowser(baseDir, "brave-1");
    await pairBrowser(baseDir, "impostor", "Internal");

    expect(await shownNames(baseDir)).toEqual({
      "chrome-1": "Brave on Windows",
      internal: "Internal",
      "brave-1": "Brave on Windows (2)",
      impostor: "Internal (2)",
    });
  });

  test("forgetting a device renames nobody, and the next connect of its twin takes the free name", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await pairBrowser(baseDir, "brave-1");
    await pairBrowser(baseDir, "brave-2", "Brave on Windows", { connected: ["brave-1"] });

    await removePairedDevice("brave-1", baseDir, { revoke: false });

    expect(await shownNames(baseDir)).toEqual({ "brave-2": "Brave on Windows (2)" });
    // A reconnect's metadata, still calling itself "Brave on Windows", renames nothing either.
    await updatePairedDeviceMetadata("brave-2", { displayName: "Brave on Windows" }, baseDir);
    expect(await shownNames(baseDir)).toEqual({ "brave-2": "Brave on Windows (2)" });

    const record = await markDevicePairingConnected("brave-2", undefined, baseDir, connected("brave-2"));

    expect(record?.label).toBeUndefined();
    expect(await shownNames(baseDir)).toEqual({ "brave-2": "Brave on Windows" });
  });

  test("a numbered device takes its machine's name at a connect from a stale device, never from a live one", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await pairBrowser(baseDir, "brave-1");
    await pairBrowser(baseDir, "brave-2");
    await markDevicePairingConnected("brave-1", Date.now() - DAY, baseDir);

    await markDevicePairingConnected("brave-2", undefined, baseDir, connected("brave-2"));
    expect(await shownNames(baseDir)).toEqual({ "brave-1": "Brave on Windows", "brave-2": "Brave on Windows (2)" });

    // Unseen for longer than the stale mark, but connected all along.
    await markDevicePairingConnected("brave-1", Date.now() - (STALE_AFTER_DAYS + 1) * DAY, baseDir);
    await markDevicePairingConnected("brave-2", undefined, baseDir, connected("brave-1", "brave-2"));
    expect(await shownNames(baseDir)).toEqual({ "brave-1": "Brave on Windows", "brave-2": "Brave on Windows (2)" });

    const record = await markDevicePairingConnected("brave-2", undefined, baseDir, connected("brave-2"));

    expect(record).toMatchObject({ deviceId: "brave-2" });
    expect(record?.label).toBeUndefined();
    expect(await shownNames(baseDir)).toEqual({ "brave-1": "Brave on Windows (2)", "brave-2": "Brave on Windows" });
  });

  test("a re-approval keeps the name the device has", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await pairBrowser(baseDir, "brave-1");
    await pairBrowser(baseDir, "brave-2");
    await markDevicePairingConnected("brave-1", Date.now() - (STALE_AFTER_DAYS + 1) * DAY, baseDir);

    const again = await pairBrowser(baseDir, "brave-2", "Brave on Windows", { connected: [] });

    expect(again.label).toBe("Brave on Windows (2)");
    expect(await shownNames(baseDir)).toEqual({ "brave-1": "Brave on Windows", "brave-2": "Brave on Windows (2)" });
  });

  test("numbers a device whose reconnect reports a name another device shows", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await pairBrowser(baseDir, "brave-1");
    await pairBrowser(baseDir, "chrome-1", "Chrome on Windows");

    await updatePairedDeviceMetadata("chrome-1", { displayName: "Brave on Windows" }, baseDir);

    expect(await shownNames(baseDir)).toEqual({ "brave-1": "Brave on Windows", "chrome-1": "Brave on Windows (2)" });
  });

  // The extension lets a person say what their browser is called, and a number
  // this store gave must not stand over that the way an operator's label does.
  test("works a numbered name out again when the person renames the browser, and keeps an operator's label", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await pairBrowser(baseDir, "brave-1");
    await pairBrowser(baseDir, "brave-2", "Brave on Windows", { connected: ["brave-1"] });
    await pairBrowser(baseDir, "brave-3", "Brave on Windows", { connected: ["brave-1"] });
    await setPairedDeviceLabel("brave-3", "Kitchen", baseDir);

    await updatePairedDeviceMetadata("brave-2", { displayName: "Work Brave" }, baseDir);
    await updatePairedDeviceMetadata("brave-3", { displayName: "Home Brave" }, baseDir);

    expect(await shownNames(baseDir)).toEqual({
      "brave-1": "Brave on Windows",
      "brave-2": "Work Brave",
      "brave-3": "Kitchen",
    });
    expect((await getPairedDevice("brave-2", baseDir))?.labelNumbered).toBeUndefined();
  });

  test("refuses an operator's name another device already shows, and changes nothing", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await pairBrowser(baseDir, "brave-1");
    await pairBrowser(baseDir, "chrome-1", "Chrome on Windows");

    await expect(setPairedDeviceLabel("chrome-1", "BRAVE on windows", baseDir)).resolves.toEqual({
      status: "name-taken",
      takenBy: "Brave on Windows",
    });
    expect((await getPairedDevice("chrome-1", baseDir))?.label).toBeUndefined();
    // Its own name, in another case, is its own to take.
    await expect(setPairedDeviceLabel("chrome-1", "chrome ON windows", baseDir)).resolves.toMatchObject({
      status: "renamed",
      label: "chrome ON windows",
    });
  });

  test("numbers the machine's name again when the operator clears a label it would clash under", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    await pairBrowser(baseDir, "brave-1");
    await pairBrowser(baseDir, "brave-2", "Brave on Windows", { connected: ["brave-1"] });
    await setPairedDeviceLabel("brave-2", "Work Brave", baseDir);

    await expect(setPairedDeviceLabel("brave-2", undefined, baseDir)).resolves.toEqual({
      status: "renamed",
      deviceId: "brave-2",
      label: "Brave on Windows (2)",
    });
  });

  test("a reinstall takes its old row's name given by hand, and never a number the store gave it", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    const pair = async (deviceId: string, machineId: string, options: ApproveDevicePairingOptions) => {
      const request = await requestDevicePairing(
        { deviceId, publicKey: `${deviceId}-key`, displayName: "WORKSTATION1", machineId, role: "node", scopes: [] },
        baseDir,
      );
      const approved = await approveDevicePairing(request.request.requestId, options, baseDir);
      return approved?.status === "approved" ? approved.device : undefined;
    };
    await pair("studio", "e".repeat(64), {});
    await setPairedDeviceLabel("studio", "Studio", baseDir);
    await pair("pc", "f".repeat(64), {});
    // Approved as a new device beside a row of the same machine id that was
    // seen lately: perhaps a clone of one image, so the name stays put.
    await pair("pc-again", "f".repeat(64), { replace: false, connectedDeviceIds: new Set() });
    expect(await shownNames(baseDir)).toEqual({
      studio: "Studio",
      pc: "WORKSTATION1",
      "pc-again": "WORKSTATION1 (2)",
    });

    const studio = await pair("studio-new", "e".repeat(64), {});
    const pc = await pair("pc-new", "f".repeat(64), {});

    expect(studio?.label).toBe("Studio");
    expect(pc?.label).toBeUndefined();
    expect(await shownNames(baseDir)).toEqual({ "studio-new": "Studio", "pc-new": "WORKSTATION1" });
  });

  test("at boot, gives an installation's existing twins names of their own, the device in use first", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    const row = (deviceId: string, createdAtMs: number, extra: Partial<PairedDevice> = {}): PairedDevice => ({
      deviceId,
      publicKey: `${deviceId}-key`,
      displayName: "Brave on Windows",
      role: "node",
      createdAtMs,
      approvedAtMs: createdAtMs,
      ...extra,
    });
    // As an older build left it: three rows showing one name, one of them
    // labelled by the operator with a name nobody else has, and the runtime's
    // own identity, which is never renamed.
    const pairedPath = await writePaired(baseDir, {
      "brave-new": row("brave-new", 3_000, { lastConnectedAtMs: 9_000 }),
      "brave-old": row("brave-old", 1_000, { lastConnectedAtMs: 5_000 }),
      "brave-mid": row("brave-mid", 2_000),
      kitchen: row("kitchen", 500, { label: "Kitchen" }),
      reserved: row("reserved", 4_000, { displayName: "Brave on Windows" }),
    });

    const first = await ensureUniquePairedDeviceNames({ protectedDeviceIds: ["reserved"], baseDir });

    expect(first.renamed.toSorted()).toEqual(["brave-mid", "brave-new", "brave-old"]);
    expect(await shownNames(baseDir)).toEqual({
      reserved: "Brave on Windows",
      "brave-new": "Brave on Windows (2)",
      "brave-old": "Brave on Windows (3)",
      "brave-mid": "Brave on Windows (4)",
      kitchen: "Kitchen",
    });
    expect((await getPairedDevice("brave-new", baseDir))?.labelNumbered).toBe(true);
    // Once is enough: a second boot finds nothing to do and writes nothing.
    const before = await readFile(pairedPath, "utf8");
    await expect(ensureUniquePairedDeviceNames({ protectedDeviceIds: ["reserved"], baseDir })).resolves.toEqual({
      renamed: [],
    });
    expect(await readFile(pairedPath, "utf8")).toBe(before);
  });

  // "Never overwrite a name the operator or an agent set by hand" (operator,
  // 2026-11-18): an older build let two be given one name, and both stand.
  test("at boot, two names given by hand stand even where they clash", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    const named = (deviceId: string, createdAtMs: number): PairedDevice => ({
      deviceId,
      publicKey: `${deviceId}-key`,
      displayName: `${deviceId} machine`,
      label: "Kitchen",
      createdAtMs,
      approvedAtMs: createdAtMs,
    });
    await writePaired(baseDir, { a: named("a", 1_000), b: named("b", 2_000) });

    await expect(ensureUniquePairedDeviceNames({ baseDir })).resolves.toEqual({ renamed: [] });

    expect(await shownNames(baseDir)).toEqual({ a: "Kitchen", b: "Kitchen" });
  });

  test("at boot, the device in use keeps the name, and a name given by hand is skipped over", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    const device = (deviceId: string, displayName: string, createdAtMs: number, label?: string): PairedDevice => ({
      deviceId,
      publicKey: `${deviceId}-key`,
      displayName,
      ...(label ? { label } : {}),
      createdAtMs,
      approvedAtMs: createdAtMs,
    });
    await writePaired(baseDir, {
      newer: device("newer", "WORKSTATION1", 2_000),
      older: device("older", "workstation1", 1_000),
      // An operator's own label that the numbering would otherwise reach for.
      labelled: device("labelled", "x", 3_000, "WORKSTATION1 (2)"),
    });

    await ensureUniquePairedDeviceNames({ baseDir });

    expect(await shownNames(baseDir)).toEqual({
      newer: "WORKSTATION1",
      older: "workstation1 (3)",
      labelled: "WORKSTATION1 (2)",
    });
  });
});

describe("paired device sign-in method, version and surface", () => {
  test("stores signInMethod, clientVersion and surface on approval and preserves them across repairs and reconnects", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    const initial = await requestDevicePairing(
      {
        deviceId: "ext-1",
        publicKey: "ext-1-key",
        displayName: "Brave on Windows",
        role: "node",
        scopes: [],
        clientVersion: "1.0.9",
        surface: "browser",
      },
      baseDir,
    );
    await approveDevicePairing(initial.request.requestId, { signInMethod: "extension-address" }, baseDir);
    expect(await getPairedDevice("ext-1", baseDir)).toMatchObject({
      signInMethod: "extension-address",
      clientVersion: "1.0.9",
      surface: "browser",
    });

    // Repair approval without version/surface/method preserves all three fields.
    const repair = await requestDevicePairing(
      {
        deviceId: "ext-1",
        publicKey: "ext-1-key",
        displayName: "Brave on Windows",
        role: "node",
        scopes: [],
      },
      baseDir,
    );
    await approveDevicePairing(repair.request.requestId, { signInMethod: "manual" }, baseDir);
    expect(await getPairedDevice("ext-1", baseDir)).toMatchObject({
      signInMethod: "extension-address",
      clientVersion: "1.0.9",
      surface: "browser",
    });

    // Ordinary device-token reconnect updates version and surface without clearing signInMethod.
    await markDevicePairingConnected("ext-1", 1_000, baseDir, {
      clientVersion: "1.1.0",
      surface: "browser",
    });
    expect(await getPairedDevice("ext-1", baseDir)).toMatchObject({
      signInMethod: "extension-address",
      clientVersion: "1.1.0",
      surface: "browser",
    });

    // Re-authenticating with a fresh bootstrap token updates signInMethod.
    await markDevicePairingConnected("ext-1", 2_000, baseDir, {
      signInMethod: "extension-page",
      clientVersion: "1.1.0",
      surface: "browser",
    });
    expect(await getPairedDevice("ext-1", baseDir)).toMatchObject({
      signInMethod: "extension-page",
      clientVersion: "1.1.0",
      surface: "browser",
    });

    // A later reconnect without a new signInMethod keeps the recorded value.
    await markDevicePairingConnected("ext-1", 3_000, baseDir, {});
    expect(await getPairedDevice("ext-1", baseDir)).toMatchObject({
      signInMethod: "extension-page",
      clientVersion: "1.1.0",
      surface: "browser",
    });
  });

  test("preserves absent signInMethod on a legacy device across repair approvals unless replaceSignInMethod is set", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    const first = await requestDevicePairing(
      { deviceId: "legacy-1", publicKey: "legacy-1-key", role: "node", scopes: [] },
      baseDir,
    );
    await approveDevicePairing(first.request.requestId, baseDir);
    expect((await getPairedDevice("legacy-1", baseDir))?.signInMethod).toBeUndefined();

    const repair = await requestDevicePairing(
      { deviceId: "legacy-1", publicKey: "legacy-1-key", role: "node", scopes: [] },
      baseDir,
    );
    await approveDevicePairing(repair.request.requestId, { signInMethod: "manual" }, baseDir);
    expect((await getPairedDevice("legacy-1", baseDir))?.signInMethod).toBeUndefined();

    const reauth = await requestDevicePairing(
      { deviceId: "legacy-1", publicKey: "legacy-1-key", role: "node", scopes: [] },
      baseDir,
    );
    await approveDevicePairing(
      reauth.request.requestId,
      { signInMethod: "platform-token", replaceSignInMethod: true },
      baseDir,
    );
    expect((await getPairedDevice("legacy-1", baseDir))?.signInMethod).toBe("platform-token");
  });

  test("carries extension-address and unknown approver provenance and signedInUserId onto repairs and new approvals", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));

    // Existing node paired via terminal-code gets upgraded by an extension-address operator.
    const initial = await requestDevicePairing(
      { deviceId: "node-1", publicKey: "node-1-key", role: "node", scopes: [] },
      baseDir,
    );
    await approveDevicePairing(initial.request.requestId, { signInMethod: "terminal-code" }, baseDir);
    expect(await getPairedDevice("node-1", baseDir)).toMatchObject({
      signInMethod: "terminal-code",
    });

    const roleUpgrade = await requestDevicePairing(
      { deviceId: "node-1", publicKey: "node-1-key", role: "operator", scopes: ["operator.admin"] },
      baseDir,
    );
    await approveDevicePairing(
      roleUpgrade.request.requestId,
      { signInMethod: "extension-address", signedInUserId: "user-ann" },
      baseDir,
    );
    expect(await getPairedDevice("node-1", baseDir)).toMatchObject({
      signInMethod: "extension-address",
      signedInUserId: "user-ann",
    });

    // A later unknown approval does not downgrade extension-address to unknown or overwrite signedInUserId.
    const secondRepair = await requestDevicePairing(
      { deviceId: "node-1", publicKey: "node-1-key", role: "operator", scopes: ["operator.admin"] },
      baseDir,
    );
    await approveDevicePairing(
      secondRepair.request.requestId,
      { signInMethod: "unknown", signedInUserId: "user-bob" },
      baseDir,
    );
    expect(await getPairedDevice("node-1", baseDir)).toMatchObject({
      signInMethod: "extension-address",
      signedInUserId: "user-ann",
    });

    // An unknown approver upgrading a setup-code device propagates unknown.
    const setupNode = await requestDevicePairing(
      { deviceId: "node-2", publicKey: "node-2-key", role: "node", scopes: [] },
      baseDir,
    );
    await approveDevicePairing(setupNode.request.requestId, { signInMethod: "setup-code" }, baseDir);
    const unknownUpgrade = await requestDevicePairing(
      { deviceId: "node-2", publicKey: "node-2-key", role: "operator", scopes: ["operator.read"] },
      baseDir,
    );
    await approveDevicePairing(unknownUpgrade.request.requestId, { signInMethod: "unknown" }, baseDir);
    expect((await getPairedDevice("node-2", baseDir))?.signInMethod).toBe("unknown");

    // New manually approved device carries signedInUserId.
    const fresh = await requestDevicePairing(
      { deviceId: "op-new", publicKey: "op-new-key", role: "operator", scopes: ["operator.admin"] },
      baseDir,
    );
    await approveDevicePairing(
      fresh.request.requestId,
      { signInMethod: "extension-address", signedInUserId: "user-ann" },
      baseDir,
    );
    expect(await getPairedDevice("op-new", baseDir)).toMatchObject({
      signInMethod: "extension-address",
      signedInUserId: "user-ann",
    });
  });

  test("does not downgrade a browser node surface to computer on reconnect unless metadata-upgrade changes deviceFamily", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-"));
    const first = await requestDevicePairing(
      {
        deviceId: "browser-node-1",
        publicKey: "browser-node-1-key",
        role: "node",
        scopes: [],
        surface: "browser",
      },
      baseDir,
    );
    await approveDevicePairing(first.request.requestId, { signInMethod: "extension-page" }, baseDir);
    expect((await getPairedDevice("browser-node-1", baseDir))?.surface).toBe("browser");

    // Reconnect metadata patch or markDevicePairingConnected with "computer" keeps "browser".
    await updatePairedDeviceMetadata("browser-node-1", { surface: "computer" }, baseDir);
    expect((await getPairedDevice("browser-node-1", baseDir))?.surface).toBe("browser");
    await markDevicePairingConnected("browser-node-1", 1_000, baseDir, { surface: "computer" });
    expect((await getPairedDevice("browser-node-1", baseDir))?.surface).toBe("browser");

    // An approved repair that does not change deviceFamily keeps "browser".
    const sameFamilyRepair = await requestDevicePairing(
      {
        deviceId: "browser-node-1",
        publicKey: "browser-node-1-key",
        role: "node",
        scopes: [],
        surface: "computer",
      },
      baseDir,
    );
    await approveDevicePairing(sameFamilyRepair.request.requestId, { signInMethod: "manual" }, baseDir);
    expect((await getPairedDevice("browser-node-1", baseDir))?.surface).toBe("browser");

    // An approved metadata-upgrade that explicitly changes deviceFamily updates surface.
    const familyUpgrade = await requestDevicePairing(
      {
        deviceId: "browser-node-1",
        publicKey: "browser-node-1-key",
        deviceFamily: "desktop",
        role: "node",
        scopes: [],
        surface: "computer",
      },
      baseDir,
    );
    await approveDevicePairing(familyUpgrade.request.requestId, { signInMethod: "manual" }, baseDir);
    expect((await getPairedDevice("browser-node-1", baseDir))?.surface).toBe("computer");
  });

  describe("state file read error handling", () => {
    function makeErrno(code: string, filePath: string): NodeJS.ErrnoException {
      const err = new Error(`${code}: ${filePath}`) as NodeJS.ErrnoException;
      err.code = code;
      err.path = filePath;
      return err;
    }

    function spyReadFailure(targetPath: string, code: string, failCount: number) {
      const originalReadFile = fs.readFile.bind(fs);
      let seen = 0;
      return vi.spyOn(fs, "readFile").mockImplementation(((
        filePath: Parameters<typeof fs.readFile>[0],
        options?: Parameters<typeof fs.readFile>[1],
      ) => {
        if (typeof filePath === "string" && filePath === targetPath) {
          seen += 1;
          if (seen <= failCount) {
            return Promise.reject(makeErrno(code, targetPath));
          }
        }
        return originalReadFile(filePath, options);
      }) as typeof fs.readFile);
    }

    test("treats missing device list files as empty", async () => {
      const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-empty-"));
      expect(await isDeviceRevoked("dev-missing", baseDir)).toBe(false);
      expect(await listDevicePairing(baseDir)).toEqual({ pending: [], paired: [] });
    });

    test.each(["EMFILE", "EACCES"] as const)(
      "retries transient %s on revoked.json and keeps the revoked list intact",
      async (code) => {
        const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-revoked-transient-"));
        await setupPairedOperatorDevice(baseDir, ["operator.read"]);
        await removePairedDevice("device-1", baseDir, { revoke: true });
        const { revokedPath } = resolvePairingPaths(baseDir, "devices");

        let spy = spyReadFailure(revokedPath, code, 1);
        try {
          expect(await isDeviceRevoked("device-1", baseDir)).toBe(true);
        } finally {
          spy.mockRestore();
        }

        spy = spyReadFailure(revokedPath, code, 1);
        try {
          await requestDevicePairing(
            { deviceId: "device-2", publicKey: "public-key-2", role: "operator", scopes: ["operator.read"] },
            baseDir,
          );
        } finally {
          spy.mockRestore();
        }
        expect(JSON.parse(await readFile(revokedPath, "utf8"))).toContain("device-1");
      },
    );

    test.each(["EMFILE", "EACCES"] as const)(
      "propagates lasting %s on revoked.json without overwriting disk",
      async (code) => {
        const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-revoked-lasting-"));
        await setupPairedOperatorDevice(baseDir, ["operator.read"]);
        await removePairedDevice("device-1", baseDir, { revoke: true });
        const { revokedPath } = resolvePairingPaths(baseDir, "devices");
        const before = await readFile(revokedPath, "utf8");

        const spy = spyReadFailure(revokedPath, code, Number.POSITIVE_INFINITY);
        try {
          await expect(isDeviceRevoked("device-1", baseDir)).rejects.toMatchObject({ code });
          await expect(
            requestDevicePairing(
              { deviceId: "device-2", publicKey: "public-key-2", role: "operator", scopes: ["operator.read"] },
              baseDir,
            ),
          ).rejects.toMatchObject({ code });
        } finally {
          spy.mockRestore();
        }
        expect(await readFile(revokedPath, "utf8")).toBe(before);
      },
    );

    test.each(["EMFILE", "EACCES"] as const)(
      "retries transient %s on paired.json and keeps the paired list intact",
      async (code) => {
        const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-paired-transient-"));
        await setupPairedOperatorDevice(baseDir, ["operator.read"]);
        const { pairedPath } = resolvePairingPaths(baseDir, "devices");

        let spy = spyReadFailure(pairedPath, code, 1);
        try {
          expect((await getPairedDevice("device-1", baseDir))?.deviceId).toBe("device-1");
        } finally {
          spy.mockRestore();
        }

        spy = spyReadFailure(pairedPath, code, 1);
        try {
          await requestDevicePairing(
            { deviceId: "device-2", publicKey: "public-key-2", role: "operator", scopes: ["operator.read"] },
            baseDir,
          );
        } finally {
          spy.mockRestore();
        }
        expect(Object.keys(JSON.parse(await readFile(pairedPath, "utf8")) as Record<string, unknown>)).toContain(
          "device-1",
        );
      },
    );

    test.each(["EMFILE", "EACCES"] as const)(
      "propagates lasting %s on paired.json without overwriting disk",
      async (code) => {
        const baseDir = await mkdtemp(join(tmpdir(), "player-one-device-pairing-paired-lasting-"));
        await setupPairedOperatorDevice(baseDir, ["operator.read"]);
        const { pairedPath } = resolvePairingPaths(baseDir, "devices");
        const before = await readFile(pairedPath, "utf8");

        const spy = spyReadFailure(pairedPath, code, Number.POSITIVE_INFINITY);
        try {
          await expect(getPairedDevice("device-1", baseDir)).rejects.toMatchObject({ code });
          await expect(
            requestDevicePairing(
              { deviceId: "device-2", publicKey: "public-key-2", role: "operator", scopes: ["operator.read"] },
              baseDir,
            ),
          ).rejects.toMatchObject({ code });
        } finally {
          spy.mockRestore();
        }
        expect(await readFile(pairedPath, "utf8")).toBe(before);
      },
    );
  });
});
