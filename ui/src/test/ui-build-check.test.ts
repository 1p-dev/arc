import { beforeEach, describe, expect, it, vi } from "vitest";

// The module under test snapshots document asset refs at import time, so each
// test rebuilds the head, resets the module registry, and re-imports.

const BOOT_HEAD = `
  <link rel="stylesheet" href="/assets/index-AbC123.css">
  <link rel="manifest" href="/__branding__/manifest.webmanifest">
  <script type="module" src="/assets/index-AbC123.js"></script>
`;

const SAME_BUILD_HTML = `<!doctype html><html><head>
  <title>Player One AI</title>
  <link rel="stylesheet" href="/assets/index-AbC123.css">
  <link rel="manifest" href="/__branding__/manifest.webmanifest">
  <script type="module" src="/assets/index-AbC123.js"></script>
</head><body></body></html>`;

// Same build but served through sendIndexHtml: branding tags rewritten with
// cache-busted URLs. Must NOT read as a new build.
const REBRANDED_SAME_BUILD_HTML = SAME_BUILD_HTML
  .replace("<title>Player One AI</title>", "<title>Acme</title>")
  .replace("/__branding__/manifest.webmanifest", "/__branding__/manifest.webmanifest?v=42");

const NEW_BUILD_HTML = SAME_BUILD_HTML.replaceAll("AbC123", "XyZ789");

// The same build with its assets pointed at a UI asset origin, as the runtime serves it once the origin answers.
// A change of host alone must NOT read as a new build, either way round.
const ASSET_ORIGIN_SAME_BUILD_HTML = SAME_BUILD_HTML.replaceAll('"/assets/', '"https://assets.example.com/assets/');

function setBootHead(html: string): void {
  document.head.innerHTML = html;
}

function stubFetchHtml(html: string): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () => ({
    ok: true,
    headers: { get: () => "text/html; charset=utf-8" },
    text: async () => html,
  }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function importModule() {
  return await import("@/lib/ui-build-check");
}

describe("ui-build-check", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
    // jsdom 20 has no AbortSignal.timeout; the module only needs a signal.
    if (typeof AbortSignal.timeout !== "function") {
      (AbortSignal as unknown as { timeout: (ms: number) => AbortSignal }).timeout = () =>
        new AbortController().signal;
    }
  });

  it("is inert when the page has no hashed assets (dev server)", async () => {
    setBootHead(`<script type="module" src="/src/main.tsx"></script>`);
    const fetchMock = stubFetchHtml(NEW_BUILD_HTML);
    const { probeUiBuild } = await importModule();
    await expect(probeUiBuild()).resolves.toBe("fresh");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports fresh when the served build matches the loaded one", async () => {
    setBootHead(BOOT_HEAD);
    stubFetchHtml(SAME_BUILD_HTML);
    const { probeUiBuild, uiBuildKnownStale } = await importModule();
    await expect(probeUiBuild()).resolves.toBe("fresh");
    expect(uiBuildKnownStale()).toBe(false);
  });

  it("ignores serve-time branding rewrites on the same build", async () => {
    setBootHead(BOOT_HEAD);
    stubFetchHtml(REBRANDED_SAME_BUILD_HTML);
    const { probeUiBuild } = await importModule();
    await expect(probeUiBuild()).resolves.toBe("fresh");
  });

  it("ignores a switch to or from a UI asset origin on the same build", async () => {
    setBootHead(BOOT_HEAD);
    stubFetchHtml(ASSET_ORIGIN_SAME_BUILD_HTML);
    let { probeUiBuild } = await importModule();
    await expect(probeUiBuild()).resolves.toBe("fresh");

    vi.resetModules();
    setBootHead(BOOT_HEAD.replaceAll('"/assets/', '"https://assets.example.com/assets/'));
    stubFetchHtml(SAME_BUILD_HTML);
    ({ probeUiBuild } = await importModule());
    await expect(probeUiBuild()).resolves.toBe("fresh");

    vi.resetModules();
    setBootHead(BOOT_HEAD.replaceAll('"/assets/', '"https://assets.example.com/assets/'));
    stubFetchHtml(NEW_BUILD_HTML);
    ({ probeUiBuild } = await importModule());
    await expect(probeUiBuild()).resolves.toBe("stale");
  });

  it("reports stale when the served assets changed, and stays stale", async () => {
    setBootHead(BOOT_HEAD);
    const fetchMock = stubFetchHtml(NEW_BUILD_HTML);
    const { probeUiBuild, uiBuildKnownStale } = await importModule();
    await expect(probeUiBuild()).resolves.toBe("stale");
    expect(uiBuildKnownStale()).toBe(true);
    // Sticky: no re-probe once stale is known.
    await expect(probeUiBuild()).resolves.toBe("stale");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // The regression this module exists to prevent: a saturated runtime times out
  // the probe, and the tab used to read that as "fresh" and say nothing while
  // running a stale bundle.
  it("reports unknown when the probe times out, never fresh", async () => {
    setBootHead(BOOT_HEAD);
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new DOMException("The operation was aborted.", "TimeoutError");
    }));
    const { probeUiBuild, uiBuildKnownStale } = await importModule();
    await expect(probeUiBuild()).resolves.toBe("unknown");
    // Not sticky: the next reconnect must probe again rather than latch doubt.
    expect(uiBuildKnownStale()).toBe(false);
  });

  it("reports unknown on a fetch failure", async () => {
    setBootHead(BOOT_HEAD);
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new Error("network down");
    }));
    const { probeUiBuild } = await importModule();
    await expect(probeUiBuild()).resolves.toBe("unknown");
  });

  it("reports unknown on a non-OK response", async () => {
    setBootHead(BOOT_HEAD);
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: false,
      headers: { get: () => "text/html" },
      text: async () => "<html></html>",
    })));
    const { probeUiBuild } = await importModule();
    await expect(probeUiBuild()).resolves.toBe("unknown");
  });

  it("reports unknown on a non-HTML response", async () => {
    setBootHead(BOOT_HEAD);
    const fetchMock = vi.fn(async () => ({
      ok: true,
      headers: { get: () => "application/json" },
      text: async () => "{}",
    }));
    vi.stubGlobal("fetch", fetchMock);
    const { probeUiBuild } = await importModule();
    await expect(probeUiBuild()).resolves.toBe("unknown");
  });

  it("reports unknown when the served HTML carries no asset refs", async () => {
    setBootHead(BOOT_HEAD);
    stubFetchHtml("<!doctype html><html><head></head><body></body></html>");
    const { probeUiBuild } = await importModule();
    await expect(probeUiBuild()).resolves.toBe("unknown");
  });
});
