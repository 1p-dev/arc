import { beforeEach, describe, expect, it, vi } from "vitest";

// The module under test snapshots document asset refs at import time, so each
// test rebuilds the head, resets the module registry, and re-imports.

const BOOT_HEAD = `
  <link rel="stylesheet" href="/assets/index-AbC123.css">
  <link rel="manifest" href="/__branding__/manifest.webmanifest">
  <script type="module" src="/assets/index-AbC123.js"></script>
`;

const SAME_BUILD_HTML = `<!doctype html><html><head>
  <title>Easy AI</title>
  <link rel="stylesheet" href="/assets/index-AbC123.css">
  <link rel="manifest" href="/__branding__/manifest.webmanifest">
  <script type="module" src="/assets/index-AbC123.js"></script>
</head><body></body></html>`;

// Same build but served through sendIndexHtml: branding tags rewritten with
// cache-busted URLs. Must NOT read as a new build.
const REBRANDED_SAME_BUILD_HTML = SAME_BUILD_HTML
  .replace("<title>Easy AI</title>", "<title>Acme</title>")
  .replace("/__branding__/manifest.webmanifest", "/__branding__/manifest.webmanifest?v=42");

const NEW_BUILD_HTML = SAME_BUILD_HTML.replaceAll("AbC123", "XyZ789");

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
    const { checkUiBuildStale } = await importModule();
    await expect(checkUiBuildStale()).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports fresh when the served build matches the loaded one", async () => {
    setBootHead(BOOT_HEAD);
    stubFetchHtml(SAME_BUILD_HTML);
    const { checkUiBuildStale, uiBuildKnownStale } = await importModule();
    await expect(checkUiBuildStale()).resolves.toBe(false);
    expect(uiBuildKnownStale()).toBe(false);
  });

  it("ignores serve-time branding rewrites on the same build", async () => {
    setBootHead(BOOT_HEAD);
    stubFetchHtml(REBRANDED_SAME_BUILD_HTML);
    const { checkUiBuildStale } = await importModule();
    await expect(checkUiBuildStale()).resolves.toBe(false);
  });

  it("reports stale when the served assets changed, and stays stale", async () => {
    setBootHead(BOOT_HEAD);
    const fetchMock = stubFetchHtml(NEW_BUILD_HTML);
    const { checkUiBuildStale, uiBuildKnownStale } = await importModule();
    await expect(checkUiBuildStale()).resolves.toBe(true);
    expect(uiBuildKnownStale()).toBe(true);
    // Sticky: no re-probe once stale is known.
    await expect(checkUiBuildStale()).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("treats a fetch failure as fresh", async () => {
    setBootHead(BOOT_HEAD);
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new Error("network down");
    }));
    const { checkUiBuildStale } = await importModule();
    await expect(checkUiBuildStale()).resolves.toBe(false);
  });

  it("treats a non-HTML response as fresh", async () => {
    setBootHead(BOOT_HEAD);
    const fetchMock = vi.fn(async () => ({
      ok: true,
      headers: { get: () => "application/json" },
      text: async () => "{}",
    }));
    vi.stubGlobal("fetch", fetchMock);
    const { checkUiBuildStale } = await importModule();
    await expect(checkUiBuildStale()).resolves.toBe(false);
  });
});
