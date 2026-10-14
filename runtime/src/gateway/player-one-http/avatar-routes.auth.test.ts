/**
 * `/__avatars__` is read without sign-in (an <img>, Slack fetching an agent's
 * face), and it also takes a project avatar upload (`PUT
 * /__avatars__/projects/<id>.webp`). Only the reads may be anonymous: anything
 * else needs the operator's sign-in, the header rule the `/__jobs__` uploads
 * use. The UI uploads with its paired device's operator token.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAgentAvatarHttpHandler } from "./routes.js";

const RUNTIME_TOKEN = "runtime-shared-token-for-avatar-tests"; // secret-scan-ok: test fixture
const WRITER = { id: "device-writer", token: "device-writer-token-avatars-0123" }; // secret-scan-ok: test fixture
const READER = { id: "device-reader", token: "device-reader-token-avatars-0123" }; // secret-scan-ok: test fixture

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

async function call(method: string, url: string, headers: Record<string, string> = {}): Promise<number> {
  const req = Readable.from([Buffer.from("not-a-webp")]) as unknown as Record<string, unknown>;
  req.method = method;
  req.url = url;
  req.headers = headers;
  let status = 0;
  const res = {
    headersSent: false,
    setHeader() {},
    writeHead(code: number) {
      status = code;
      return res;
    },
    end() {
      return res;
    },
  };
  await createAgentAvatarHttpHandler({ stateDir, logger: { warn: () => {} } })(req, res);
  return status;
}

const UPLOAD = "/__avatars__/projects/project-1.webp";
// The handler's first check after sign-in: a PNG is refused as 415, so a 415
// proves the request got past authorisation without writing anything.
const PNG = { "content-type": "image/png" };

beforeAll(() => {
  stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "avatar-routes-auth-")));
  fs.mkdirSync(path.join(stateDir, "devices"), { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "devices", "paired.json"),
    JSON.stringify({
      [WRITER.id]: pairedDevice(WRITER.id, WRITER.token, ["operator.read", "operator.write"]),
      [READER.id]: pairedDevice(READER.id, READER.token, ["operator.read"]),
    }),
  );
});

afterAll(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
});

beforeEach(() => {
  for (const name of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_GATEWAY_TOKEN", "CLAWDBOT_GATEWAY_TOKEN"]) {
    previous[name] = process.env[name];
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_GATEWAY_TOKEN = RUNTIME_TOKEN; // secret-scan-ok: test fixture
  delete process.env.CLAWDBOT_GATEWAY_TOKEN;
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

describe("writes under /__avatars__", () => {
  it("refuse a project avatar upload without sign-in", async () => {
    expect(await call("PUT", UPLOAD, PNG)).toBe(401);
  });

  it("refuse any other non-read without sign-in", async () => {
    for (const method of ["POST", "DELETE", "PATCH"]) {
      expect(await call(method, UPLOAD, PNG), method).toBe(401);
      expect(await call(method, "/__avatars__/main", PNG), method).toBe(401);
    }
  });

  it("refuse a paired device without the write scope", async () => {
    expect(await call("PUT", UPLOAD, { ...PNG, authorization: `Bearer ${READER.token}` })).toBe(401);
  });

  it("let the UI's signed-in upload through: a paired device with the write scope", async () => {
    expect(await call("PUT", UPLOAD, { ...PNG, authorization: `Bearer ${WRITER.token}` })).toBe(415);
  });

  it("let the runtime's own token through", async () => {
    expect(await call("PUT", UPLOAD, { ...PNG, authorization: `Bearer ${RUNTIME_TOKEN}` })).toBe(415);
  });

  it("leave reads and the CORS preflight open", async () => {
    expect(await call("GET", UPLOAD)).not.toBe(401);
    expect(await call("HEAD", UPLOAD)).not.toBe(401);
    expect(await call("OPTIONS", UPLOAD)).toBe(204);
  });
});
