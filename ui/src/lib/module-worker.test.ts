import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startModuleWorker } from "./module-worker";

class FakeWorker extends EventTarget {
  static started: Array<{ url: string; options: WorkerOptions | undefined }> = [];
  constructor(url: string | URL, options?: WorkerOptions) {
    super();
    FakeWorker.started.push({ url: String(url), options });
  }
}

let blobs: Blob[] = [];
let revoked: string[] = [];

beforeEach(() => {
  FakeWorker.started = [];
  blobs = [];
  revoked = [];
  vi.stubGlobal("Worker", FakeWorker);
  vi.spyOn(URL, "createObjectURL").mockImplementation((blob: Blob) => {
    blobs.push(blob);
    return `blob:${self.location.origin}/shim-${blobs.length}`;
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation((url: string) => {
    revoked.push(url);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("startModuleWorker", () => {
  it("starts a same-origin script from its own URL, as before", () => {
    startModuleWorker("/assets/cubeSwarm.worker-AbCd1234.js");
    expect(FakeWorker.started).toEqual([
      { url: `${self.location.origin}/assets/cubeSwarm.worker-AbCd1234.js`, options: { type: "module", name: undefined } },
    ]);
    expect(blobs).toHaveLength(0);
  });

  it("starts a script on a UI asset origin through a blob: module that imports it", async () => {
    const worker = startModuleWorker("https://assets.example.com/assets/cubeSwarm.worker-AbCd1234.js");
    expect(FakeWorker.started).toHaveLength(1);
    expect(FakeWorker.started[0]?.url.startsWith("blob:")).toBe(true);
    expect(FakeWorker.started[0]?.options).toEqual({ type: "module", name: undefined });
    expect(await blobs[0]?.text()).toBe('import "https://assets.example.com/assets/cubeSwarm.worker-AbCd1234.js";');
    expect(revoked).toEqual([]);
    worker.dispatchEvent(new Event("message"));
    expect(revoked).toEqual([FakeWorker.started[0]?.url]);
  });

  it("writes the imported URL as a string literal, whatever it holds", async () => {
    startModuleWorker('https://assets.example.com/assets/a";alert(1)//.js');
    const source = (await blobs[0]?.text()) ?? "";
    expect(source.startsWith('import "https://assets.example.com/assets/a%22;alert(1)//.js";')).toBe(true);
  });
});
