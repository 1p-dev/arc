import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getVisualBrowserBackend,
  registerVisualBrowserBackend,
  resetVisualBrowserBackendsForTest,
  stopVisualBrowserBackend,
  type VisualBrowserBackend,
} from "./visual-browser-registry.js";

afterEach(() => {
  resetVisualBrowserBackendsForTest();
});

describe("visual browser registry", () => {
  it("retains a backend when stopping it fails so cleanup can be retried", async () => {
    const stop = vi.fn().mockRejectedValue(new Error("browser tree is still alive"));
    const backend: VisualBrowserBackend = {
      mode: "local",
      noVncPort: 6080,
      downloadDir: "/tmp/easy-browser-downloads/first",
      cdpDownloadDir: "/tmp/easy-browser-downloads/first",
      stop,
    };
    registerVisualBrowserBackend("client-one", backend);

    await expect(stopVisualBrowserBackend("client-one")).rejects.toThrow(
      "browser tree is still alive",
    );

    expect(getVisualBrowserBackend("client-one")).toBe(backend);
  });

  it("does not delete a replacement registered while the previous backend stops", async () => {
    let releaseStop: (() => void) | undefined;
    const first: VisualBrowserBackend = {
      mode: "local",
      noVncPort: 6080,
      downloadDir: "/tmp/easy-browser-downloads/first",
      cdpDownloadDir: "/tmp/easy-browser-downloads/first",
      stop: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            releaseStop = resolve;
          }),
      ),
    };
    const replacement: VisualBrowserBackend = {
      mode: "local",
      noVncPort: 6081,
      downloadDir: "/tmp/easy-browser-downloads/replacement",
      cdpDownloadDir: "/tmp/easy-browser-downloads/replacement",
      stop: vi.fn(async () => {}),
    };
    registerVisualBrowserBackend("client-one", first);

    const stopping = stopVisualBrowserBackend("client-one");
    registerVisualBrowserBackend("client-one", replacement);
    releaseStop?.();
    await stopping;

    expect(getVisualBrowserBackend("client-one")).toBe(replacement);
  });
});
