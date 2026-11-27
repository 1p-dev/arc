import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startModuleWorker } from "./module-worker";

class FakeWorker extends EventTarget {
  static started: Array<{ url: string; options: WorkerOptions | undefined }> = [];
  constructor(url: string | URL, options?: WorkerOptions) {
    super();
    FakeWorker.started.push({ url: String(url), options });
  }
}

/** What each blob: URL was made from; jsdom's Blob cannot be read back in every version. */
class FakeBlob {
  constructor(readonly parts: string[], readonly options?: BlobPropertyBag) {}
}

let blobs: FakeBlob[] = [];
let revoked: string[] = [];

beforeEach(() => {
  FakeWorker.started = [];
  blobs = [];
  revoked = [];
  vi.stubGlobal("Worker", FakeWorker);
  vi.stubGlobal("Blob", FakeBlob);
  // jsdom has no blob: URLs, so these are set rather than spied on.
  URL.createObjectURL = (blob: Blob) => {
    blobs.push(blob as unknown as FakeBlob);
    return `blob:${self.location.origin}/shim-${blobs.length}`;
  };
  URL.revokeObjectURL = (url: string) => {
    revoked.push(url);
  };
});

const { createObjectURL, revokeObjectURL } = URL;
afterEach(() => {
  vi.unstubAllGlobals();
  URL.createObjectURL = createObjectURL;
  URL.revokeObjectURL = revokeObjectURL;
});

describe("startModuleWorker", () => {
  it("starts a same-origin script from its own URL, as before", () => {
    startModuleWorker("/assets/cubeSwarm.worker-AbCd1234.js");
    expect(FakeWorker.started).toEqual([
      { url: `${self.location.origin}/assets/cubeSwarm.worker-AbCd1234.js`, options: { type: "module", name: undefined } },
    ]);
    expect(blobs).toHaveLength(0);
  });

  it("starts a script on a UI asset origin through a blob: module that imports it", () => {
    const worker = startModuleWorker("https://assets.example.com/assets/cubeSwarm.worker-AbCd1234.js");
    expect(FakeWorker.started).toHaveLength(1);
    expect(FakeWorker.started[0]?.url.startsWith("blob:")).toBe(true);
    expect(FakeWorker.started[0]?.options).toEqual({ type: "module", name: undefined });
    expect(blobs[0]?.parts).toEqual(['import "https://assets.example.com/assets/cubeSwarm.worker-AbCd1234.js";']);
    expect(blobs[0]?.options).toEqual({ type: "text/javascript" });
    expect(revoked).toEqual([]);
    worker.dispatchEvent(new Event("message"));
    expect(revoked).toEqual([FakeWorker.started[0]?.url]);
  });

  it("writes the imported URL as a string literal, whatever it holds", () => {
    startModuleWorker('https://assets.example.com/assets/a";alert(1)//.js');
    const source = blobs[0]?.parts.join("") ?? "";
    expect(source.startsWith('import "https://assets.example.com/assets/a%22;alert(1)//.js";')).toBe(true);
  });
});
