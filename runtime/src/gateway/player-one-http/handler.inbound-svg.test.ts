/**
 * An SVG that arrived from outside, through a channel, is served with a policy
 * that keeps the picture and drops its script; everything else on the two file
 * routes, above all what the agents write into a workspace, is served as it
 * always was.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const workspaceDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jobs-inbound-svg-ws-")));

vi.mock("../../workspaces/manager.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../workspaces/manager.js")>();
  return {
    ...actual,
    workspaceGet: async (id: string) => (id === "ws-1" ? { id: "ws-1", localPath: workspaceDir } : null),
  };
});

const { jobsHttpHandler } = await import("./handler.js");

const RUNTIME_TOKEN = "runtime-shared-token-for-inbound-svg-tests"; // secret-scan-ok: test fixture
const SVG = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><rect width="4" height="4"/></svg>';
const POLICY = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:";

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
  stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jobs-inbound-svg-state-")));
});

afterAll(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
  fs.rmSync(workspaceDir, { recursive: true, force: true });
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

describe("an SVG received through a channel", () => {
  it("is served from the media store with the picture-only policy, and still as a picture", async () => {
    const received = write(path.join(stateDir, "media"), "inbound/3f1c.svg", SVG);
    const served = await get(mediaFile(received));
    expect(served.status).toBe(200);
    expect(served.headers["Content-Type"]).toBe("image/svg+xml");
    expect(served.headers["Content-Security-Policy"]).toBe(POLICY);
    expect(served.headers["X-Content-Type-Options"]).toBe("nosniff");
    // The body is the picture, untouched: an <img> shows it as before.
    expect(served.body).toBe(SVG);
  });

  it("is served from a chat workspace's media/inbound copy with the same policy", async () => {
    write(workspaceDir, "media/inbound/photo-from-telegram.svg", SVG);
    const served = await get(workspaceFile("media/inbound/photo-from-telegram.svg"));
    expect(served.status).toBe(200);
    expect(served.headers["Content-Security-Policy"]).toBe(POLICY);
    expect(served.headers["X-Content-Type-Options"]).toBe("nosniff");
    expect(served.body).toBe(SVG);
  });
});

describe("everything else is served exactly as before", () => {
  const untouched = (served: Served) => {
    expect(served.status).toBe(200);
    expect(served.headers).not.toHaveProperty("Content-Security-Policy");
    expect(served.headers).not.toHaveProperty("X-Content-Type-Options");
  };

  it("an SVG and an HTML page an agent wrote in the workspace", async () => {
    write(workspaceDir, "site/logo.svg", SVG);
    write(workspaceDir, "site/index.html", "<!doctype html><script>document.title = 'mine'</script>");
    write(workspaceDir, "media/generated/chart.svg", SVG);
    untouched(await get(workspaceFile("site/logo.svg")));
    untouched(await get(workspaceFile("site/index.html")));
    untouched(await get(workspaceFile("media/generated/chart.svg")));
    // Only the workspace's own media/inbound counts, not a folder of that name deeper down.
    write(workspaceDir, "project/media/inbound/drawing.svg", SVG);
    untouched(await get(workspaceFile("project/media/inbound/drawing.svg")));
  });

  it("an SVG the instance made itself in the media store", async () => {
    untouched(await get(mediaFile(write(path.join(stateDir, "media"), "tool-image-generation/a.svg", SVG))));
    untouched(await get(mediaFile(write(path.join(stateDir, "media"), "outbound/b.svg", SVG))));
  });

  it("a received picture that is not an SVG", async () => {
    write(workspaceDir, "media/inbound/photo.png", "png-bytes");
    const served = await get(workspaceFile("media/inbound/photo.png"));
    untouched(served);
    expect(served.headers["Content-Type"]).toBe("image/png");
    untouched(await get(mediaFile(write(path.join(stateDir, "media"), "inbound/c.png", "png-bytes"))));
  });
});
