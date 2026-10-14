/**
 * Characterisation pins for the `whatsapp_connect` tool (plugin-migration
 * chunk 16, row B5 of the chunk's TESTS.md).
 *
 * 360 lines with no test, and the part worth pinning is the SAFETY GATE: the
 * tool refuses to mint a pairing QR while `channels.whatsapp.dmPolicy` is
 * `pairing` or unset, because a QR scanned under that policy links a phone
 * that anybody can then message the agent from. That refusal is three
 * branches, plus a deliberate pass-through when the config cannot be read at
 * all, and nothing anywhere else enforces it.
 *
 * The rest is the QR lifecycle -- write the PNG under the managed temp dir,
 * serve it with a three-minute TTL, revoke the previous token first, revoke on
 * a successful pairing -- and the disconnect flow, which prefers the runtime's
 * in-process logout bridge and falls back to clearing credential directories.
 *
 * The doubles name the RUNTIME modules (`infra/managed-temp.js`,
 * `canon/paths.js`, `config/credential-paths.js`, `agents/tools/serve-file.js`)
 * rather than the plugin-sdk seams in front of them. The seams re-export
 * exactly those modules, so the doubles hold both before and after this tool
 * moves into the runtime, and none of them goes inert on the way.
 *
 * The WhatsApp login API is a REAL file on disk at one of the tool's candidate
 * paths, because the tool loads it with `createRequire` at runtime and caches
 * the result in module state for the life of the process. One stub is written
 * once and steered per case through a control file it reads on every call.
 */

import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The paths live inside vi.hoisted with the spies: `vi.mock` factories are
// hoisted above every other statement in the file, and the tool reads the
// managed temp dir at MODULE LOAD, so a plain `const` above would still be in
// its temporal dead zone when the factory runs.
const fixture = vi.hoisted(() => {
  const fsMod = require("node:fs") as typeof import("node:fs");
  const osMod = require("node:os") as typeof import("node:os");
  const pathMod = require("node:path") as typeof import("node:path");
  const dir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "whatsapp-connect-"));
  return {
    root: dir,
    stateDir: pathMod.join(dir, "state"),
    configPath: pathMod.join(dir, "1p.json"),
    qrDir: pathMod.join(dir, "managed-tmp"),
    controlPath: pathMod.join(dir, "control.json"),
  };
});

const { root, stateDir, configPath, qrDir, controlPath } = fixture;

const mocks = vi.hoisted(() => ({
  serveFilePath: vi.fn(),
  removeServedFile: vi.fn(),
  resolveCredentialLayout: vi.fn(),
}));

// The managed temp dir is read at MODULE LOAD (`const QR_DIR = ...`), so this
// has to be a mock rather than an env var set in beforeEach.
vi.mock("../../runtime/src/infra/managed-temp.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveManagedPlayerOneTmpDir: () => fixture.qrDir,
}));

vi.mock("../../runtime/src/canon/paths.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolvePlayerOneConfigPath: () => fixture.configPath,
  resolvePlayerOneStateDir: () => fixture.stateDir,
  playerOneStatePath: (...parts: string[]) => nodePath.join(fixture.stateDir, ...parts),
}));

vi.mock("../../runtime/src/config/credential-paths.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveCredentialLayout: mocks.resolveCredentialLayout,
}));

vi.mock("../../runtime/src/agents/tools/serve-file.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  serveFilePath: mocks.serveFilePath,
  removeServedFile: mocks.removeServedFile,
}));

// The tool asks the shared dist probe where the SHIPPED extensions are, and
// left real that probe resolves the `player-one` package from this checkout -- whose
// `runtime/dist/extensions/whatsapp/login-qr-api.js` is a REAL compiled
// module. The tool would then load that instead of the stub below, and every
// case here would exercise the live WhatsApp extension. Pointed at an empty
// directory so the state-dir candidate is the one that answers, which is the
// arrangement these cases are about. `whatsapp-connect.module-paths.test.ts`
// is where the resolution itself is pinned.
vi.mock("../../runtime/src/platform/dist-path.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolvePlayerOneDistDir: () => nodePath.join(fixture.root, "no-such-dist"),
}));

import { createWhatsAppConnectTool } from "../../runtime/src/agents/tools/whatsapp-connect.js";

type Control = {
  start?: { qrDataUrl?: string; message: string };
  startThrows?: string;
  wait?: { connected: boolean; message: string };
  calls?: Array<{ fn: string; opts: unknown }>;
};

/** A 1x1 PNG, so the base64 the tool writes is a real image. */
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const QR_DATA_URL = `data:image/png;base64,${PNG_BASE64}`;

function setControl(control: Control): void {
  nodeFs.writeFileSync(controlPath, JSON.stringify({ ...control, calls: [] }), "utf8");
}

function readControl(): Control {
  return JSON.parse(nodeFs.readFileSync(controlPath, "utf8")) as Control;
}

function writeConfig(value: unknown): void {
  nodeFs.writeFileSync(configPath, JSON.stringify(value), "utf8");
}

function payload(result: unknown): any {
  const r = result as { content: Array<{ type: string; text: string }> };
  expect(r.content).toHaveLength(1);
  return JSON.parse(r.content[0].text);
}

beforeAll(() => {
  // The stub lives at the tool's SECOND candidate path, `statePath("extensions",
  // "whatsapp", "login-qr-api.js")`, which the canon double above controls.
  const apiDir = nodePath.join(stateDir, "extensions", "whatsapp");
  nodeFs.mkdirSync(apiDir, { recursive: true });
  nodeFs.writeFileSync(
    nodePath.join(apiDir, "login-qr-api.js"),
    `const fs = require("fs");
const CONTROL = ${JSON.stringify(controlPath)};
function read() { return JSON.parse(fs.readFileSync(CONTROL, "utf8")); }
function record(fn, opts) {
  const c = read();
  c.calls = c.calls || [];
  c.calls.push({ fn, opts });
  fs.writeFileSync(CONTROL, JSON.stringify(c));
  return c;
}
exports.startWebLoginWithQr = async (opts) => {
  const c = record("startWebLoginWithQr", opts);
  if (c.startThrows) throw new Error(c.startThrows);
  return c.start;
};
exports.waitForWebLogin = async (opts) => {
  const c = record("waitForWebLogin", opts);
  return c.wait;
};
`,
    "utf8",
  );
});

afterAll(() => {
  try {
    nodeFs.rmSync(root, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

beforeEach(() => {
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.serveFilePath.mockReturnValue({
    token: "a".repeat(32),
    filename: "whatsapp-qr.png",
    expiresAt: 1_800_000_000_000,
  });
  mocks.resolveCredentialLayout.mockReturnValue({
    allCredentialDirs: [nodePath.join(root, "creds-a"), nodePath.join(root, "creds-b")],
  });
  setControl({ start: { message: "no qr" }, wait: { connected: false, message: "waiting" } });
  writeConfig({
    channels: { whatsapp: { enabled: true, dmPolicy: "allowlist", allowFrom: ["+441234"] } },
  });
  delete (globalThis as Record<string, unknown>).__g1_logoutChannelAccount;
});

afterEach(() => {
  delete (globalThis as Record<string, unknown>).__g1_logoutChannelAccount;
  for (const dir of ["creds-a", "creds-b"]) {
    try {
      nodeFs.rmSync(nodePath.join(root, dir), { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

const tool = () => createWhatsAppConnectTool("agent:main:aa:1");

describe("whatsapp_connect: the tool's contract (B5)", () => {
  it("declares the name, label, description and schema", () => {
    const t = tool();
    expect(t.name).toBe("whatsapp_connect");
    expect(t.label).toBe("WhatsApp Connect");
    expect(t.description).toBe(
      "Connect or disconnect WhatsApp. Use 'start' to generate a scannable QR code URL, 'wait' to confirm the scan, 'status' to check connection, 'disconnect' to unlink and clear credentials. IMPORTANT: before calling 'start', you must configure channels.whatsapp with dmPolicy 'allowlist' and the user's phone number in allowFrom. The tool will refuse to generate a QR if the policy is unsafe.",
    );
    expect((t.parameters as any).required).toEqual(["action"]);
    expect((t.parameters as any).properties.action.enum).toEqual([
      "start",
      "wait",
      "status",
      "disconnect",
    ]);
  });

  it("refuses an unknown action", async () => {
    expect(payload(await tool().execute("id", { action: "explode" }))).toEqual({
      error: "unknown_action",
      message: "Unknown action: explode",
    });
  });
});

describe("whatsapp_connect: the safety gate before a QR is minted (B5)", () => {
  it("refuses when the channel is absent or not enabled", async () => {
    for (const whatsapp of [undefined, { enabled: false, dmPolicy: "allowlist", allowFrom: ["+1"] }]) {
      writeConfig({ channels: whatsapp ? { whatsapp } : {} });
      const answer = payload(await tool().execute("id", { action: "start" }));
      expect(answer.error).toBe("not_configured");
      expect(answer.message).toContain("WhatsApp channel is not enabled");
    }
    expect(readControl().calls).toEqual([]);
  });

  it("refuses dmPolicy 'pairing', and an unset policy with no allowFrom", async () => {
    for (const whatsapp of [
      { enabled: true, dmPolicy: "pairing", allowFrom: ["+1"] },
      { enabled: true },
    ]) {
      writeConfig({ channels: { whatsapp } });
      const answer = payload(await tool().execute("id", { action: "start" }));
      expect(answer.error).toBe("unsafe_policy");
      expect(answer.message).toContain("BLOCKED");
    }
    expect(readControl().calls).toEqual([]);
  });

  it("refuses an allowlist policy whose allowFrom is empty, absent or not a list", async () => {
    // All three land on `empty_allowlist`, including the absent one: naming
    // `allowlist` explicitly takes the config past the `unsafe_policy` branch,
    // which only fires for `pairing` or for no policy at all.
    for (const allowFrom of [[], undefined, "not-an-array"]) {
      writeConfig({ channels: { whatsapp: { enabled: true, dmPolicy: "allowlist", allowFrom } } });
      const answer = payload(await tool().execute("id", { action: "start" }));
      expect(answer.error).toBe("empty_allowlist");
    }
    expect(readControl().calls).toEqual([]);
  });

  it("passes through when the config cannot be read at all", async () => {
    // Deliberate: an image whose config lives somewhere this tool cannot see
    // must not be locked out of pairing. Recorded, not endorsed.
    nodeFs.writeFileSync(configPath, "{ not json", "utf8");
    setControl({ start: { message: "already linked" } });

    const answer = payload(await tool().execute("id", { action: "start" }));

    expect(answer.error).toBeUndefined();
    expect(readControl().calls?.map((c) => c.fn)).toEqual(["startWebLoginWithQr"]);
  });

  it("does NOT gate wait, status or disconnect on the policy", async () => {
    writeConfig({ channels: { whatsapp: { enabled: true, dmPolicy: "pairing" } } });
    setControl({ start: { message: "already linked" }, wait: { connected: false, message: "no" } });

    expect(payload(await tool().execute("id", { action: "wait" })).connected).toBe(false);
    expect(payload(await tool().execute("id", { action: "status" })).connected).toBe(true);
  });
});

describe("whatsapp_connect: the QR lifecycle (B5)", () => {
  it("writes the PNG under the managed temp dir and returns a served URL, not base64", async () => {
    setControl({ start: { qrDataUrl: QR_DATA_URL, message: "scan me" } });

    const answer = payload(await tool().execute("id", { action: "start", timeoutMs: 5_000 }));

    expect(readControl().calls?.[0]).toEqual({
      fn: "startWebLoginWithQr",
      opts: { force: false, timeoutMs: 5_000 },
    });
    expect(mocks.serveFilePath).toHaveBeenCalledTimes(1);
    const [filePath, opts] = mocks.serveFilePath.mock.calls[0] as [string, Record<string, unknown>];
    expect(nodePath.dirname(filePath)).toBe(qrDir);
    expect(nodePath.basename(filePath)).toMatch(/^whatsapp-qr-\d+\.png$/);
    expect(opts).toEqual({
      contentType: "image/png",
      filename: "whatsapp-qr.png",
      ttlMinutes: 3,
      // The QR image is written for this serve: runtime-created, so it goes
      // when the serve ends, and a serve of a file that is not is left alone (#856).
      ownsFile: true,
      servedFor: "whatsapp login QR",
    });
    // The bytes on disk are the decoded PNG, not the data URL.
    expect(nodeFs.readFileSync(filePath).subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );

    const url = `/__files__/${"a".repeat(32)}/whatsapp-qr.png`;
    expect(answer).toEqual({
      qrUrl: url,
      qrMarkdown: `![WhatsApp QR Code](${url})`,
      expiresAt: new Date(1_800_000_000_000).toISOString(),
      message: "scan me",
      instructions:
        "IMPORTANT: You MUST include the qrMarkdown value above verbatim in your response so the QR image renders inline in the chat. The user cannot see tool results directly.",
    });
    expect(JSON.stringify(answer)).not.toContain(PNG_BASE64);
  });

  it("defaults the start timeout to 30s and passes `force` through", async () => {
    setControl({ start: { qrDataUrl: QR_DATA_URL, message: "scan me" } });
    await tool().execute("id", { action: "start", force: true });
    expect(readControl().calls?.[0].opts).toEqual({ force: true, timeoutMs: 30_000 });
  });

  it("revokes the token the previous QR minted before minting the next one", async () => {
    // The active token is MODULE state, not per-tool-instance: a second tool
    // object built later in the same process still revokes the first one's QR.
    // That is why this pins the PAIRING (mint "first" -> revoke "first") rather
    // than "no revoke on the first call" -- earlier cases in this file have
    // already left a token behind, which is itself the behaviour.
    mocks.serveFilePath.mockReturnValue({
      token: "first-token".padEnd(32, "0"),
      filename: "whatsapp-qr.png",
      expiresAt: 1_800_000_000_000,
    });
    setControl({ start: { qrDataUrl: QR_DATA_URL, message: "scan me" } });
    await tool().execute("id", { action: "start" });

    mocks.removeServedFile.mockClear();
    mocks.serveFilePath.mockReturnValue({
      token: "second-token".padEnd(32, "0"),
      filename: "whatsapp-qr.png",
      expiresAt: 1_800_000_000_000,
    });
    setControl({ start: { qrDataUrl: QR_DATA_URL, message: "scan me" } });
    await createWhatsAppConnectTool("agent:main:aa:2").execute("id", { action: "start" });

    expect(mocks.removeServedFile).toHaveBeenCalledExactlyOnceWith("first-token".padEnd(32, "0"));
  });

  it("answers with a null url and a hint when no QR came back", async () => {
    setControl({ start: { message: "WhatsApp is already linked" } });

    expect(payload(await tool().execute("id", { action: "start" }))).toEqual({
      qrUrl: null,
      message: "WhatsApp is already linked",
      hint: "WhatsApp may already be connected. Use action 'status' to check.",
    });
    expect(mocks.serveFilePath).not.toHaveBeenCalled();
  });

  it("reports a thrown login failure as a tool error", async () => {
    setControl({ startThrows: "socket closed" });
    expect(payload(await tool().execute("id", { action: "start" }))).toEqual({
      error: "error",
      message: "socket closed",
    });
  });
});

describe("whatsapp_connect: wait and status (B5)", () => {
  it("waits with the default 120s and revokes the QR only on success", async () => {
    mocks.serveFilePath.mockReturnValue({
      token: "wait-token".padEnd(32, "0"),
      filename: "whatsapp-qr.png",
      expiresAt: 1_800_000_000_000,
    });
    setControl({ start: { qrDataUrl: QR_DATA_URL, message: "scan me" } });
    await tool().execute("id", { action: "start" });
    const activeToken = "wait-token".padEnd(32, "0");
    mocks.removeServedFile.mockClear();

    setControl({ wait: { connected: false, message: "still waiting" } });
    expect(payload(await tool().execute("id", { action: "wait" }))).toEqual({
      connected: false,
      message: "still waiting",
    });
    expect(readControl().calls?.[0].opts).toEqual({ timeoutMs: 120_000 });
    expect(mocks.removeServedFile).not.toHaveBeenCalled();

    setControl({ wait: { connected: true, message: "linked" } });
    expect(payload(await tool().execute("id", { action: "wait", timeoutMs: 9_000 }))).toEqual({
      connected: true,
      message: "linked",
    });
    expect(readControl().calls?.[0].opts).toEqual({ timeoutMs: 9_000 });
    expect(mocks.removeServedFile).toHaveBeenCalledExactlyOnceWith(activeToken);
  });

  it("derives status from the absence of a QR AND the `already linked` wording", async () => {
    setControl({ start: { message: "WhatsApp is already linked" } });
    expect(payload(await tool().execute("id", { action: "status" })).connected).toBe(true);
    expect(readControl().calls?.[0].opts).toEqual({ force: false });

    setControl({ start: { message: "not connected" } });
    expect(payload(await tool().execute("id", { action: "status" })).connected).toBe(false);

    // A QR came back, so a link is not established even if the text says so.
    setControl({ start: { qrDataUrl: QR_DATA_URL, message: "already linked" } });
    expect(payload(await tool().execute("id", { action: "status" })).connected).toBe(false);
  });
});

describe("whatsapp_connect: disconnect (B5)", () => {
  it("prefers the gateway's in-process logout bridge and needs no restart", async () => {
    const logout = vi.fn().mockResolvedValue({ cleared: true });
    (globalThis as Record<string, unknown>).__g1_logoutChannelAccount = logout;
    nodeFs.mkdirSync(nodePath.join(root, "creds-a", "whatsapp"), { recursive: true });

    const answer = payload(await tool().execute("id", { action: "disconnect" }));

    expect(logout).toHaveBeenCalledExactlyOnceWith("whatsapp");
    expect(answer).toMatchObject({ disconnected: true, cleared: true });
    expect(answer.message).toContain("No gateway restart needed.");
    // The bridge owns the credentials; the fallback must not also delete them.
    expect(nodeFs.existsSync(nodePath.join(root, "creds-a", "whatsapp"))).toBe(true);
  });

  it("reports a bridge that found nothing to clear", async () => {
    (globalThis as Record<string, unknown>).__g1_logoutChannelAccount = vi
      .fn()
      .mockResolvedValue({ cleared: false });

    const answer = payload(await tool().execute("id", { action: "disconnect" }));
    expect(answer).toMatchObject({ disconnected: true, cleared: false });
    expect(answer.message).toContain("no stored credentials found");
  });

  it("falls back to clearing every credential directory when the bridge throws", async () => {
    (globalThis as Record<string, unknown>).__g1_logoutChannelAccount = vi
      .fn()
      .mockRejectedValue(new Error("no channel manager"));
    nodeFs.mkdirSync(nodePath.join(root, "creds-a", "whatsapp"), { recursive: true });
    nodeFs.mkdirSync(nodePath.join(root, "creds-b", "whatsapp"), { recursive: true });

    const answer = payload(await tool().execute("id", { action: "disconnect" }));

    expect(mocks.resolveCredentialLayout).toHaveBeenCalledWith({ stateDir });
    expect(answer.disconnected).toBe(true);
    expect(answer.message).toContain("The gateway should be restarted");
    expect(nodeFs.existsSync(nodePath.join(root, "creds-a", "whatsapp"))).toBe(false);
    expect(nodeFs.existsSync(nodePath.join(root, "creds-b", "whatsapp"))).toBe(false);
  });

  it("reports already-disconnected when no credential directory exists", async () => {
    const answer = payload(await tool().execute("id", { action: "disconnect" }));
    expect(answer).toEqual({
      disconnected: false,
      message: "No WhatsApp credentials found -- already disconnected.",
    });
  });
});
