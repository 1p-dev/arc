/**
 * What authorises the `/__jobs__` routes that are not file reads.
 *
 * A signed file link (`?expires=&sig=&deviceId=`) is what the browser puts in
 * an `<img>` or `<video>` or opens in a tab, and it authorises the two file
 * reads (`workspace-file`, `media-file`) and nothing else. Uploads, the vault
 * routes, the voice credential route and device-bootstrap issue read the
 * Authorization header only. A paired device's operator token is accepted for
 * uploads and the vault when the device holds the admin scope; device-bootstrap
 * issue and the voice credential route take the shared runtime token alone.
 */
import { createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { jobsHttpHandler } from "./handler.js";

const RUNTIME_TOKEN = "runtime-shared-token-for-tests"; // secret-scan-ok: test fixture
const ADMIN = { id: "device-admin", token: "device-admin-token-0123456789" }; // secret-scan-ok: test fixture
const WRITER = { id: "device-writer", token: "device-writer-token-0123456789" }; // secret-scan-ok: test fixture
const READER = { id: "device-reader", token: "device-reader-token-0123456789" }; // secret-scan-ok: test fixture

let stateDir = "";
const previous: Record<string, string | undefined> = {};

function pairedDevice(id: string, token: string, scopes: string[]) {
  return {
    deviceId: id,
    publicKey: `${id}-key`,
    role: "operator",
    roles: ["operator"],
    scopes,
    tokens: { operator: { token, role: "operator", scopes, createdAtMs: 1 } },
    createdAtMs: 1,
    approvedAtMs: 1,
  };
}

/** The link the browser signs for a file it shows: valid for days, bound to one file. */
function signedFileQuery(device: { id: string; token: string }): string {
  const expires = Math.floor(Date.now() / 1000) + 24 * 60 * 60;
  const workspaceId = "ws-1";
  const filePath = "photos/cat.png";
  const sig = createHmac("sha256", device.token).update(`${expires}:${workspaceId}:${filePath}`).digest("hex");
  const query = new URLSearchParams({
    workspaceId,
    path: filePath,
    expires: String(expires),
    deviceId: device.id,
    sig,
  });
  return query.toString();
}

type Recorded = { status: number; body: string };

async function call(
  method: string,
  url: string,
  headers: Record<string, string> = {},
  body?: Record<string, unknown>,
): Promise<Recorded> {
  const encoded = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  const req = Readable.from(encoded ? [encoded] : []) as unknown as Record<string, unknown>;
  req.method = method;
  req.url = url;
  req.headers = {
    ...headers,
    ...(encoded ? { "content-type": "application/json", "content-length": String(encoded.length) } : {}),
  };
  req.socket = { remoteAddress: "127.0.0.1" };
  const recorded: Recorded = { status: 0, body: "" };
  const res = {
    headersSent: false,
    setHeader() {},
    writeHead(status: number) {
      recorded.status = status;
      return res;
    },
    end(chunk?: string | Buffer) {
      recorded.body = chunk === undefined ? "" : String(chunk);
      return res;
    },
  };
  await jobsHttpHandler(req as never, res as never);
  return recorded;
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

beforeAll(() => {
  stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jobs-bearer-auth-")));
  fs.mkdirSync(path.join(stateDir, "devices"), { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "devices", "paired.json"),
    JSON.stringify({
      [ADMIN.id]: pairedDevice(ADMIN.id, ADMIN.token, ["operator.read", "operator.write", "operator.admin"]),
      [WRITER.id]: pairedDevice(WRITER.id, WRITER.token, ["operator.read", "operator.write"]),
      [READER.id]: pairedDevice(READER.id, READER.token, ["operator.read"]),
    }),
  );
});

afterAll(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
});

beforeEach(() => {
  for (const name of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_GATEWAY_TOKEN"]) {
    previous[name] = process.env[name];
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_GATEWAY_TOKEN = RUNTIME_TOKEN; // secret-scan-ok: test fixture
});

afterEach(() => {
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
});

describe("uploads", () => {
  const status = "/__jobs__/workspace-upload/status?uploadId=no-such-upload";

  it("refuse a signed file link", async () => {
    expect((await call("GET", `${status}&${signedFileQuery(ADMIN)}`)).status).toBe(401);
  });

  it("refuse a paired device without the admin scope", async () => {
    expect((await call("GET", status, bearer(READER.token))).status).toBe(401);
    expect((await call("GET", status, bearer(WRITER.token))).status).toBe(401);
    expect(
      (
        await call("POST", "/__jobs__/workspace-upload/start", bearer(WRITER.token), {
          workspaceId: "ws-1",
          path: "uploads/test.txt",
          totalBytes: 5,
        })
      ).status,
    ).toBe(401);
  });

  it("accept a paired device with the admin scope, and the runtime token", async () => {
    // Past auth, the unknown upload is the answer.
    expect((await call("GET", status, bearer(ADMIN.token))).status).not.toBe(401);
    expect((await call("GET", status, bearer(RUNTIME_TOKEN))).status).not.toBe(401);
  });
});

describe("the vault routes", () => {
  it("refuse a signed file link and devices without the admin scope", async () => {
    expect((await call("POST", `/__jobs__/vault/store?${signedFileQuery(ADMIN)}`, {}, {})).status).toBe(401);
    expect((await call("POST", "/__jobs__/vault/store", bearer(READER.token), {})).status).toBe(401);
    expect((await call("POST", "/__jobs__/vault/store", bearer(WRITER.token), {})).status).toBe(401);
  });

  it("accept a paired device with the admin scope", async () => {
    // Past auth, the missing value is the answer.
    expect((await call("POST", "/__jobs__/vault/store", bearer(ADMIN.token), {})).status).toBe(400);
  });
});

describe("device-bootstrap issue", () => {
  it("refuses a signed file link and a paired device's token", async () => {
    expect((await call("POST", `/__jobs__/device-bootstrap/issue?${signedFileQuery(WRITER)}`)).status).toBe(401);
    expect((await call("POST", "/__jobs__/device-bootstrap/issue", bearer(WRITER.token))).status).toBe(401);
  });
});

describe("the voice routes", () => {
  it("no longer serve the voice key store's route: voice runs on the provider's connection", async () => {
    // The voice key store was retired (one-provider-connection, phase 6); a
    // provider is connected on the Accounts page.
    for (const action of ["upsert", "list", "remove"]) {
      const req = { method: "POST", url: `/__jobs__/voice-credential/${action}`, headers: bearer(RUNTIME_TOKEN) };
      expect(await jobsHttpHandler(req as never, {} as never)).toBe(false);
    }
  });

  it("no longer serve the voice-session route, even with the runtime token", async () => {
    // Only voice-bots from before the tunnel called it; calls now start and
    // end over the tunnel (`control.*`) and the `voice.*` RPCs.
    for (const action of ["start", "get", "end", "update-config"]) {
      const req = { method: "POST", url: `/__jobs__/voice-session/${action}`, headers: bearer(RUNTIME_TOKEN) };
      expect(await jobsHttpHandler(req as never, {} as never)).toBe(false);
    }
  });
});

describe("the file reads", () => {
  it("still accept the signed link for the file it names", async () => {
    // Past auth, the unknown workspace is the answer.
    const res = await call("GET", `/__jobs__/workspace-file?${signedFileQuery(WRITER)}`);
    expect(res.status).not.toBe(401);
  });
});
