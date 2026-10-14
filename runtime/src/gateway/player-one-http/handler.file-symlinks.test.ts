/**
 * The two file reads judge a file by what is on disk, not by the text of its
 * path: a symlink inside a workspace, or inside the media store, that leads out
 * of it is refused, while a symlink that stays inside is served (planning/panels
 * B29: the handler checked containment lexically and followed whatever link was
 * there when the file was read).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const workspaceDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jobs-symlink-ws-")));

vi.mock("../../workspaces/manager.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../workspaces/manager.js")>();
  return {
    ...actual,
    workspaceGet: async (id: string) => (id === "ws-1" ? { id: "ws-1", localPath: workspaceDir } : null),
  };
});

const { jobsHttpHandler } = await import("./handler.js");

const RUNTIME_TOKEN = "runtime-shared-token-for-symlink-tests"; // secret-scan-ok: test fixture
const outsideDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jobs-symlink-outside-")));

let stateDir = "";
const previous: Record<string, string | undefined> = {};

type Served = { status: number; headers: Record<string, unknown>; body: string };

async function get(url: string): Promise<Served> {
  const req = Readable.from([]) as unknown as Record<string, unknown>;
  req.method = "GET";
  req.url = url;
  req.headers = { authorization: `Bearer ${RUNTIME_TOKEN}` };
  req.socket = { remoteAddress: "127.0.0.1" };
  const served: Served = { status: 0, headers: {}, body: "" };
  const chunks: Buffer[] = [];
  const done = new Promise<void>((resolve) => {
    const res = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        chunks.push(Buffer.from(chunk));
        callback();
      },
      final(callback) {
        callback();
        resolve();
      },
    }) as Writable & Record<string, unknown>;
    res.headersSent = false;
    res.setHeader = () => {};
    res.writeHead = (status: number, headers: Record<string, unknown> = {}) => {
      served.status = status;
      served.headers = headers;
      return res;
    };
    const end = res.end.bind(res);
    res.end = ((chunk?: unknown) => {
      if (typeof chunk === "string" || Buffer.isBuffer(chunk)) {
        chunks.push(Buffer.from(chunk));
      }
      return end();
    }) as typeof res.end;
    void jobsHttpHandler(req as never, res as never);
  });
  await done;
  served.body = Buffer.concat(chunks).toString("utf8");
  return served;
}

function write(base: string, relative: string, content: string): string {
  const target = path.join(base, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

const mediaFile = (absolute: string) => `/__jobs__/media-file?${new URLSearchParams({ path: absolute })}`;
const workspaceFile = (relative: string) =>
  `/__jobs__/workspace-file?${new URLSearchParams({ workspaceId: "ws-1", path: relative })}`;

beforeAll(() => {
  stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jobs-symlink-state-")));
});

afterAll(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
  fs.rmSync(workspaceDir, { recursive: true, force: true });
  fs.rmSync(outsideDir, { recursive: true, force: true });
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

describe("a symlink on the file routes", () => {
  it("is refused when it leads out of the workspace, file or folder", async () => {
    const secret = write(outsideDir, "secret.txt", "not yours");
    fs.symlinkSync(secret, path.join(workspaceDir, "innocent.txt"));
    fs.symlinkSync(outsideDir, path.join(workspaceDir, "linked-folder"));
    expect((await get(workspaceFile("innocent.txt"))).status).toBe(403);
    expect((await get(workspaceFile("linked-folder/secret.txt"))).status).toBe(403);
  });

  it("is served when it stays inside the workspace", async () => {
    write(workspaceDir, "docs/real.md", "# inside");
    fs.symlinkSync(path.join(workspaceDir, "docs/real.md"), path.join(workspaceDir, "alias.md"));
    const served = await get(workspaceFile("alias.md"));
    expect(served.status).toBe(200);
    expect(served.body).toBe("# inside");
  });

  it("answers a dangling link as a missing file", async () => {
    fs.symlinkSync(path.join(outsideDir, "gone.txt"), path.join(workspaceDir, "dangling.txt"));
    expect((await get(workspaceFile("dangling.txt"))).status).toBe(404);
  });

  it("is refused in the media store when it leads out of it", async () => {
    const secret = write(outsideDir, "media-secret.txt", "not yours");
    const link = path.join(stateDir, "media", "inbound", "pic.png");
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(secret, link);
    expect((await get(mediaFile(link))).status).toBe(403);
  });
});
