/**
 * `answerFromOpenFile` must send exactly the length it declared, not read to
 * EOF. A workspace or media file an agent appends to after its size was read
 * would otherwise spill the extra bytes onto a keep-alive socket, in front of
 * the next response (adversarial review, S2). An empty file is answered without
 * a stream, since a read stream bounded to end -1 throws and would leak the
 * handle.
 */
import fs from "node:fs";
import { open } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { answerFromOpenFile, type OpenFile } from "./open-file-response.js";

const made: string[] = [];

afterEach(() => {
  for (const dir of made.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tmpFile(bytes: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "open-file-bounds-"));
  made.push(dir);
  const file = path.join(dir, "f.bin");
  fs.writeFileSync(file, bytes);
  return file;
}

type Served = { status: number; headers: Record<string, unknown>; body: Buffer };

async function answer(file: OpenFile, headers: Record<string, string> = {}): Promise<Served> {
  const req = Readable.from([]) as unknown as Record<string, unknown>;
  req.headers = headers;
  const served: Served = { status: 0, headers: {}, body: Buffer.alloc(0) };
  const chunks: Buffer[] = [];
  await new Promise<void>((resolve) => {
    const res = new Writable({
      write(chunk: Buffer, _enc, cb) {
        chunks.push(Buffer.from(chunk));
        cb();
      },
      final(cb) {
        cb();
        resolve();
      },
    }) as Writable & Record<string, unknown>;
    res.writeHead = (status: number, written: Record<string, unknown> = {}) => {
      served.status = status;
      served.headers = written;
      return res;
    };
    const end = res.end.bind(res);
    res.end = ((chunk?: unknown) => {
      if (typeof chunk === "string" || Buffer.isBuffer(chunk)) {
        chunks.push(Buffer.from(chunk));
      }
      return end();
    }) as typeof res.end;
    void answerFromOpenFile(req as never, res as never, file, {
      etag: '"e"',
      headers: { ETag: '"e"', ...headers },
      baseHeaders: {},
    });
  });
  served.body = Buffer.concat(chunks);
  return served;
}

async function openFile(filePath: string, size: number): Promise<OpenFile> {
  const handle = await open(filePath, "r");
  return { handle, size, mtimeMs: 1_000, mtime: new Date(1_000) };
}

function openDescriptors(): number {
  return fs.readdirSync("/proc/self/fd").length;
}

describe("answerFromOpenFile bounds the body to the declared length", () => {
  it("sends only Content-Length bytes when the file has grown since its size was read", async () => {
    // 20 bytes on disk, but the answer was built when it was 5.
    const file = await openFile(tmpFile("0123456789ABCDEFGHIJ"), 5);
    const served = await answer(file);
    expect(served.status).toBe(200);
    expect(served.headers["Content-Length"]).toBe(5);
    expect(served.body.toString()).toBe("01234");
    expect(served.body.length).toBe(5);
  });

  it("answers an empty file with a 200 and no body, and leaks no handle", async () => {
    const file = await openFile(tmpFile(""), 0);
    const served = await answer(file);
    expect(served.status).toBe(200);
    expect(served.headers["Content-Length"]).toBe(0);
    expect(served.body.length).toBe(0);
    // The handle is closed: a second close resolves rather than throwing on an open handle.
    await expect(file.handle.close()).resolves.toBeUndefined();
  });

  it.skipIf(process.platform !== "linux")("leaves no descriptor open for whole, range or empty answers", async () => {
    const before = openDescriptors();
    await answer(await openFile(tmpFile("0123456789ABCDEFGHIJ"), 5));
    await answer(await openFile(tmpFile("0123456789"), 10), { range: "bytes=2-5" });
    await answer(await openFile(tmpFile(""), 0));
    for (let tries = 0; tries < 50 && openDescriptors() !== before; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(openDescriptors()).toBe(before);
  });
});
