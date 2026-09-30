// Fixtures for the Backups page tests: fake backup parts built byte by byte
// (a zip whose first entry is a stored part.json, an `age` file, the old zip
// of parts), the jsdom Blob methods the part reader needs, and a gateway stub.

import { vi } from "vitest";

/** jsdom 20 has no Blob.arrayBuffer or Blob.text; the browser has both. */
export function installBlobReaders(): void {
  const proto = Blob.prototype as Blob & { arrayBuffer?: () => Promise<ArrayBuffer>; text?: () => Promise<string> };
  if (!("arrayBuffer" in Blob.prototype) || typeof proto.arrayBuffer !== "function") {
    Object.defineProperty(Blob.prototype, "arrayBuffer", {
      configurable: true,
      value(this: Blob) {
        return new Promise<ArrayBuffer>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result as ArrayBuffer);
          reader.onerror = () => reject(reader.error);
          reader.readAsArrayBuffer(this);
        });
      },
    });
  }
  if (typeof proto.text !== "function") {
    Object.defineProperty(Blob.prototype, "text", {
      configurable: true,
      value(this: Blob) {
        return new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result as string);
          reader.onerror = () => reject(reader.error);
          reader.readAsText(this);
        });
      },
    });
  }
}

const encoder = new TextEncoder();

function concat(...chunks: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/** A zip local entry, stored (method 0), sizes in the header. */
export function storedEntry(name: string, data: Uint8Array): Uint8Array<ArrayBuffer> {
  const nameBytes = encoder.encode(name);
  const header = new Uint8Array(30);
  const view = new DataView(header.buffer);
  view.setUint32(0, 0x04034b50, true);
  view.setUint16(4, 20, true);
  view.setUint16(6, 0, true);
  view.setUint16(8, 0, true);
  view.setUint32(18, data.length, true);
  view.setUint32(22, data.length, true);
  view.setUint16(26, nameBytes.length, true);
  view.setUint16(28, 0, true);
  return concat(header, nameBytes, data);
}

/** A schema-7 part: part.json first, then some payload. */
export function zipPart(exportId: string, partNumber: number, fileName?: string, payloadBytes = 64): File {
  const header = encoder.encode(
    JSON.stringify({ v: 1, schemaVersion: 7, exportId, partNumber, createdAt: "2026-09-30T10:00:00.000Z" }),
  );
  const body = concat(storedEntry("part.json", header), storedEntry("chats/a.json", new Uint8Array(payloadBytes)));
  const name = fileName ?? `export-${exportId}-part-${String(partNumber).padStart(3, "0")}.zip`;
  return new File([body], name, { type: "application/zip" });
}

/** An `age` part: the header lines, then ciphertext. */
export function agePart(fileName: string): File {
  const header = "age-encryption.org/v1\n-> scrypt c2FsdHNhbHRzYWx0 18\nd3JhcHBlZGtleXdyYXBwZWRrZXk\n--- bWFjbWFjbWFj\n";
  return new File([concat(encoder.encode(header), new Uint8Array(32))], fileName);
}

/** The zip of zips the old "Download all" built. */
export function zipOfParts(fileName = "backup-abc.zip"): File {
  return new File([storedEntry("export-abc-part-001.zip", new Uint8Array(16))], fileName, { type: "application/zip" });
}

export function notABackup(fileName = "holiday.jpg"): File {
  return new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])], fileName, { type: "image/jpeg" });
}

export function manifestFile(exportId: string, partCount: number): File {
  const parts = Array.from({ length: partCount }, (_, index) => ({
    partNumber: index + 1,
    filename: `export-${exportId}-part-${String(index + 1).padStart(3, "0")}.zip`,
    sha256: "0".repeat(64),
    bytes: 100,
  }));
  return new File([JSON.stringify({ schemaVersion: 7, exportId, parts })], `export-${exportId}.master-manifest.json`, {
    type: "application/json",
  });
}

export type RpcHandler = (params: Record<string, unknown>) => unknown;

/** A gateway whose `request` answers from a method table; an unknown method is a test failure. */
export function fakeGateway(handlers: Record<string, RpcHandler>) {
  const request = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
    const handler = handlers[method];
    if (!handler) throw new Error(`Unexpected method: ${method}`);
    try {
      return { ok: true, payload: await handler(params) };
    } catch (err) {
      const error = err as { code?: string; message?: string };
      return { ok: false, error: { code: error.code ?? "failed", message: error.message ?? "failed" } };
    }
  });
  return {
    status: "connected",
    error: null,
    httpBaseUrl: "https://gateway.test",
    token: "test-token",
    request,
    onStatus: vi.fn(() => () => undefined),
  };
}

/** Throw inside a handler to answer with a runtime error code. */
export function rpcError(code: string, message = code): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}
