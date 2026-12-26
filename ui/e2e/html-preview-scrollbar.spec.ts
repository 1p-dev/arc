import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Frame, type Page } from "@playwright/test";
import { buildControlUiCspHeader, computeInlineScriptHashes } from "../../runtime/src/gateway/control-ui-csp";
import { expectThumbAt, readThumb, wheelTo } from "./scrollbar-thumb";

/**
 * Verifies the sandboxed HTML file preview overlay scrollbar under Arc's REAL production Content-Security-Policy
 * (`buildControlUiCspHeader` — no `'unsafe-inline'` in `script-src`, `base-uri 'none'`, `sandbox="allow-scripts"`),
 * with classic space-taking native scrollbars enabled in headless Chromium (`ignoreDefaultArgs: ["--hide-scrollbars"]`,
 * `--disable-features=OverlayScrollbar,LocalNetworkAccessChecks`) so the blocked-script test proves a native scrollbar
 * really reserves room (`innerWidth - clientWidth > 0`) and active tests genuinely prove it is gone
 * (`innerWidth === clientWidth`).
 *
 * `LocalNetworkAccessChecks` is disabled because of how this spec serves the page, not because of Arc. `route.fulfill`
 * (used to add the policy header) hides which address the page came from, so Chromium takes the frame's requests to the
 * local server for requests from another network and blocks them. Served directly, a localhost page and a LAN page load
 * the scrollbar script, a workspace script and a workspace picture with the checks on.
 */

test.use({
  launchOptions: {
    args: ["--disable-features=OverlayScrollbar,LocalNetworkAccessChecks"],
    ignoreDefaultArgs: ["--hide-scrollbars"],
  },
});

const GALLERY = "/dev-cards/gallery-html-preview-scrollbar.html";
const TEST_RESULTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "test-results");

type GalleryVariant =
  | "default"
  | "custom-scrollbar"
  | "linked-custom-scrollbar"
  | "linked-plain-scrollbar"
  | "linked-plain-plus-google-fonts"
  | "linked-own-origin-route"
  | "google-fonts"
  | "inline-script"
  | "overflow-x-hidden"
  | "noscript-pre"
  | "oklch-dark"
  | "srgb-dark"
  | "gradient-dark"
  | "html-transform"
  | "inner-boxes"
  | "right-to-left"
  | "own-box-rules"
  | "audio-inline-no-head"
  | "audio-linked-sticky"
  | "audio-linked-html-bg-list";

/** Generates a tiny valid mono 8 kHz 8-bit PCM silent WAV (`durationSec` seconds) with zero external fixtures. */
function generateSilentWav(durationSec = 4): Buffer {
  const sampleRate = 8000;
  const numSamples = sampleRate * durationSec;
  const buf = Buffer.alloc(44 + numSamples);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + numSamples, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate, 28); // byte rate
  buf.writeUInt16LE(1, 32); // block align
  buf.writeUInt16LE(8, 34); // bits per sample
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(numSamples, 40);
  // 8-bit unsigned PCM silence is 128.
  buf.fill(128, 44);
  return buf;
}

const SILENT_WAV = generateSilentWav(60);

const WORKSPACE_STICKY_CSS = `
* { box-sizing: border-box; }
body { margin: 0; background: #131417; color: #ececf0; font-family: ui-sans-serif, system-ui, sans-serif; line-height: 1.55; }
.sticky-bar { position: sticky; top: 0; z-index: 10; display: flex; align-items: center; gap: 12px; padding: 12px 24px; background: #1c1e24; border-bottom: 1px solid #2d3039; }
.content { padding: 20px 28px 48px; }
.play-btn { padding: 6px 14px; border-radius: 8px; border: 1px solid #3c3d46; background: #262730; color: #f4f4f6; cursor: pointer; }
.player-row { display: flex; align-items: center; gap: 12px; margin-bottom: 10px; padding: 10px 12px; border-radius: 10px; background: #1e1f26; border: 1px solid #2e303a; }
.track-card { margin-bottom: 12px; padding: 14px 16px; border-radius: 10px; background: #1c1d24; border: 1px solid #2b2d36; }
.track-card h2 { margin: 0 0 6px; font-size: 15px; }
.track-card p { margin: 0; font-size: 13px; color: #a7a9b4; }
`;

const WORKSPACE_HTML_BG_CSS = `
* { box-sizing: border-box; }
html { background: #101216; color: #ececf0; font-family: ui-sans-serif, system-ui, sans-serif; line-height: 1.55; }
body { margin: 0; background: transparent; }
.sticky-blur { position: sticky; top: 0; z-index: 10; display: flex; align-items: center; gap: 12px; padding: 12px 24px; background: rgba(20, 22, 28, 0.72); backdrop-filter: blur(12px); border-bottom: 1px solid #2d3039; }
.content { padding: 20px 28px 48px; }
.play-btn { padding: 6px 14px; border-radius: 8px; border: 1px solid #3c3d46; background: #262730; color: #f4f4f6; cursor: pointer; }
.track-list { list-style: none; margin: 16px 0 0; padding: 0; display: grid; gap: 10px; }
.track-list li { padding: 12px 14px; border-radius: 10px; background: #1a1c22; border: 1px solid #2b2e38; font-size: 14px; }
`;

const WORKSPACE_AUDIO_JS = `
document.querySelector('[data-play-btn="1"]')?.addEventListener("click", () => {
  const audio = document.querySelector('[data-audio-player="0"]');
  const status = document.querySelector('[data-play-status="1"]');
  if (audio) {
    audio.play().then(() => {
      if (status) status.textContent = "Playing";
    });
  }
});
`;

const WORKSPACE_LIBRARY_JS = `
const list = document.getElementById("track-list");
const bank = document.getElementById("hidden-audio-bank");
const primary = document.querySelector('[data-audio-player="0"]');
const clipUrl = primary ? primary.getAttribute("src") : "";
if (list) {
  for (let i = 1; i <= 40; i += 1) {
    const li = document.createElement("li");
    li.textContent = "Library item " + i + ": Neutral studio segment ready for playback";
    list.appendChild(li);
  }
}
if (bank && clipUrl) {
  for (let i = 0; i < 190; i += 1) {
    const el = document.createElement("audio");
    el.preload = "none";
    el.src = clipUrl;
    bank.appendChild(el);
  }
}
document.querySelector('[data-play-btn="1"]')?.addEventListener("click", () => {
  const status = document.querySelector('[data-play-status="1"]');
  if (primary) {
    primary.play().then(() => {
      if (status) status.textContent = "Playing";
    });
  }
});
`;

async function installSignedWorkspaceRoutes(page: Page) {
  await page.route("**/__jobs__/workspace-file*", async (route) => {
    const url = new URL(route.request().url());
    const filePath = url.searchParams.get("path") ?? "";
    const sig = url.searchParams.get("sig") ?? "";
    const expires = url.searchParams.get("expires") ?? "";
    if (!sig || !expires) {
      await route.fulfill({ status: 401, body: "Unauthorized" });
      return;
    }
    const fulfillWithLength = async (contentType: string, body: string | Buffer) => {
      const byteLength = typeof body === "string" ? Buffer.byteLength(body, "utf8") : body.byteLength;
      await route.fulfill({
        status: 200,
        contentType,
        headers: {
          "access-control-allow-origin": "*",
          "accept-ranges": "bytes",
          "content-length": String(byteLength),
        },
        body,
      });
    };
    if (filePath.endsWith("styles/custom-scrollbar.css")) {
      await fulfillWithLength(
        "text/css; charset=utf-8",
        "::-webkit-scrollbar { width: 10px; } ::-webkit-scrollbar-thumb { background: #6b7280; }",
      );
      return;
    }
    if (filePath.endsWith("styles/plain.css")) {
      await fulfillWithLength("text/css; charset=utf-8", "body { color: #22211e; }");
      return;
    }
    if (filePath.endsWith("styles/sticky-player.css")) {
      await fulfillWithLength("text/css; charset=utf-8", WORKSPACE_STICKY_CSS);
      return;
    }
    if (filePath.endsWith("styles/html-bg-player.css")) {
      await fulfillWithLength("text/css; charset=utf-8", WORKSPACE_HTML_BG_CSS);
      return;
    }
    if (filePath.endsWith("scripts/audio-page.js")) {
      await fulfillWithLength("text/javascript; charset=utf-8", WORKSPACE_AUDIO_JS);
      return;
    }
    if (filePath.endsWith("scripts/library-page.js")) {
      await fulfillWithLength("text/javascript; charset=utf-8", WORKSPACE_LIBRARY_JS);
      return;
    }
    if (filePath.endsWith("audio/clip.wav")) {
      await fulfillWithLength("audio/wav", SILENT_WAV);
      return;
    }
    await route.fulfill({ status: 404, body: "Not found" });
  });
}

async function installRealControlUiCsp(page: Page): Promise<{ header: string | null }> {
  const captured: { header: string | null } = { header: null };
  await page.route("**/dev-cards/gallery-html-preview-scrollbar.html*", async (route) => {
    const response = await route.fetch();
    const html = await response.text();
    const csp = buildControlUiCspHeader({ inlineScriptHashes: computeInlineScriptHashes(html) });
    captured.header = csp;
    await route.fulfill({
      response,
      body: html,
      headers: {
        ...response.headers(),
        "content-security-policy": csp,
      },
    });
  });
  return captured;
}

async function openPreview(
  page: Page,
  opts: {
    width: number;
    height: number;
    theme: "light" | "dark";
    pageBg?: "white" | "dark" | "unset";
    variant?: GalleryVariant;
  },
): Promise<{ frame: Frame; cspHeader: string | null }> {
  const captured = await installRealControlUiCsp(page);
  await page.setViewportSize({ width: opts.width, height: opts.height });
  const qs = new URLSearchParams({
    theme: opts.theme,
    pageBg: opts.pageBg ?? "white",
    variant: opts.variant ?? "default",
  });
  await page.goto(`${GALLERY}?${qs.toString()}`, { timeout: 120_000 });
  await page.waitForSelector("body[data-gallery-ready]", { timeout: 60_000 });

  const iframeEl = page.locator('iframe[title="arrangement-notes.html"]');
  await expect(iframeEl).toBeVisible({ timeout: 30_000 });
  await expect(iframeEl).toHaveAttribute("sandbox", "allow-scripts");

  const handle = await iframeEl.elementHandle();
  if (!handle) {
    throw new Error("HTML preview iframe handle missing");
  }
  const frame = await handle.contentFrame();
  if (!frame) {
    throw new Error("HTML preview iframe contentFrame missing");
  }
  await frame.waitForSelector("h1", { timeout: 30_000 });
  await page.waitForTimeout(300);
  return { frame, cspHeader: captured.header };
}

async function thumbLuminance(frame: Frame): Promise<{ surface: string | null; luminance: number }> {
  return frame.evaluate(() => {
    const thumb = document.querySelector('[data-arc-overlay-scrollbar-track="y"] > [data-arc-overlay-scrollbar-thumb]');
    const color = thumb ? getComputedStyle(thumb).backgroundColor : "";
    const m = /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/.exec(color);
    const r = m ? Number(m[1]) : 0;
    const g = m ? Number(m[2]) : 0;
    const b = m ? Number(m[3]) : 0;
    return {
      surface: document.documentElement.getAttribute("data-arc-overlay-scrollbar-surface"),
      luminance: 0.2126 * r + 0.7152 * g + 0.0722 * b,
    };
  });
}

test("under the real Control UI CSP, inline scripts in srcDoc are blocked while the external scrollbar script runs", async ({
  page,
}) => {
  const { frame, cspHeader } = await openPreview(page, {
    width: 1280,
    height: 800,
    theme: "dark",
    pageBg: "white",
    variant: "inline-script",
  });

  expect(cspHeader).not.toBeNull();
  const scriptSrc = cspHeader!.split(";").find((d) => d.trim().startsWith("script-src ")) ?? "";
  expect(scriptSrc).toContain("'self'");
  expect(scriptSrc).not.toContain("'unsafe-inline'");

  await expect
    .poll(() => frame.evaluate(() => document.documentElement.getAttribute("data-arc-overlay-scrollbar")), {
      timeout: 10_000,
    })
    .toBe("1");

  const inlineRan = await frame.evaluate(() => document.documentElement.getAttribute("data-inline-script-ran"));
  expect(inlineRan).toBeNull();
});

test("fails open when the external scrollbar script cannot load: classic native bar takes room and page still scrolls", async ({
  page,
}) => {
  await page.route("**/html-preview-scrollbar.js*", (route) => route.abort("failed"));
  const { frame } = await openPreview(page, { width: 1280, height: 800, theme: "dark", pageBg: "white" });

  const state = await frame.evaluate(() => ({
    active: document.documentElement.getAttribute("data-arc-overlay-scrollbar"),
    scrollbarWidth: getComputedStyle(document.documentElement).scrollbarWidth,
    barWidth: window.innerWidth - document.documentElement.clientWidth,
  }));
  expect(state.active).toBeNull();
  expect(state.scrollbarWidth).not.toBe("none");
  // Proves headless Chromium really draws a classic space-taking native scrollbar when our script does not activate.
  expect(state.barWidth).toBeGreaterThan(0);

  const scrolled = await frame.evaluate(() => {
    window.scrollTo(0, 320);
    return window.scrollY;
  });
  expect(scrolled).toBeGreaterThan(200);
});

test("skips injection when an inline or linked stylesheet styles ::-webkit-scrollbar", async ({ page }) => {
  // 1. Inline <style> custom scrollbar
  const inlineRes = await openPreview(page, {
    width: 1280,
    height: 800,
    theme: "dark",
    pageBg: "dark",
    variant: "custom-scrollbar",
  });
  const inlineState = await inlineRes.frame.evaluate(() => ({
    active: document.documentElement.getAttribute("data-arc-overlay-scrollbar"),
    tracks: document.querySelectorAll("[data-arc-overlay-scrollbar-track]").length,
    barWidth: window.innerWidth - document.documentElement.clientWidth,
  }));
  expect(inlineState.active).toBeNull();
  expect(inlineState.tracks).toBe(0);
  expect(inlineState.barWidth).toBeGreaterThan(0);

  // 2. Linked workspace stylesheet (/ __jobs__/workspace-file) with ::-webkit-scrollbar -> skipped, native bar stays.
  await installSignedWorkspaceRoutes(page);
  const linkedRes = await openPreview(page, {
    width: 1280,
    height: 800,
    theme: "dark",
    pageBg: "white",
    variant: "linked-custom-scrollbar",
  });
  const linkedState = await linkedRes.frame.evaluate(() => ({
    active: document.documentElement.getAttribute("data-arc-overlay-scrollbar"),
    tracks: document.querySelectorAll("[data-arc-overlay-scrollbar-track]").length,
    barWidth: window.innerWidth - document.documentElement.clientWidth,
  }));
  expect(linkedState.active).toBeNull();
  expect(linkedState.tracks).toBe(0);
  expect(linkedState.barWidth).toBeGreaterThan(0);

  // 3. Opposite case: linked workspace stylesheet with NO scrollbar rules -> overlay scrollbar DOES activate.
  const plainLinked = await openPreview(page, {
    width: 1280,
    height: 800,
    theme: "dark",
    pageBg: "white",
    variant: "linked-plain-scrollbar",
  });
  await expect
    .poll(() => plainLinked.frame.evaluate(() => document.documentElement.getAttribute("data-arc-overlay-scrollbar")), {
      timeout: 10_000,
    })
    .toBe("1");
  expect(await plainLinked.frame.evaluate(() => window.innerWidth - document.documentElement.clientWidth)).toBe(0);

  // 4. Clean linked workspace stylesheet PLUS a Google Fonts link under real Control UI CSP -> still activates.
  await page.route("https://fonts.googleapis.com/**", (route) =>
    route.fulfill({ status: 200, contentType: "text/css", body: "/* font-face */" }),
  );
  const plainPlusFonts = await openPreview(page, {
    width: 1280,
    height: 800,
    theme: "dark",
    pageBg: "white",
    variant: "linked-plain-plus-google-fonts",
  });
  await expect
    .poll(
      () => plainPlusFonts.frame.evaluate(() => document.documentElement.getAttribute("data-arc-overlay-scrollbar")),
      { timeout: 10_000 },
    )
    .toBe("1");
  expect(await plainPlusFonts.frame.evaluate(() => window.innerWidth - document.documentElement.clientWidth)).toBe(0);

  // 5. Hostile page naming an Arc route (/oauth/finish) as a stylesheet causes ZERO requests from Arc's window.
  let ownOriginParentRequests = 0;
  await page.route("**/oauth/finish*", async (route) => {
    if (route.request().frame() === page.mainFrame()) {
      ownOriginParentRequests += 1;
    }
    await route.fulfill({ status: 200, contentType: "text/css", body: "" });
  });
  const ownRouteRes = await openPreview(page, {
    width: 1280,
    height: 800,
    theme: "dark",
    pageBg: "white",
    variant: "linked-own-origin-route",
  });
  expect(ownOriginParentRequests).toBe(0);
  expect(
    await ownRouteRes.frame.evaluate(() => document.documentElement.getAttribute("data-arc-overlay-scrollbar")),
  ).toBeNull();
});

test("still activates overlay scrollbar when a page links a Google Fonts stylesheet under real Control UI CSP", async ({
  page,
}) => {
  await page.route("https://fonts.googleapis.com/**", (route) =>
    route.fulfill({ status: 200, contentType: "text/css", body: "/* font-face */" }),
  );
  const { frame } = await openPreview(page, {
    width: 1280,
    height: 800,
    theme: "dark",
    pageBg: "white",
    variant: "google-fonts",
  });
  await expect
    .poll(() => frame.evaluate(() => document.documentElement.getAttribute("data-arc-overlay-scrollbar")), {
      timeout: 10_000,
    })
    .toBe("1");
  const barWidth = await frame.evaluate(() => window.innerWidth - document.documentElement.clientWidth);
  expect(barWidth).toBe(0);
});

const REALISTIC_AUDIO_PAGES: ReadonlyArray<{
  label: string;
  variant: "audio-inline-no-head" | "audio-linked-sticky" | "audio-linked-html-bg-list";
}> = [
  { label: "inline dark styles without <head>/<body> tags and six <audio controls>", variant: "audio-inline-no-head" },
  { label: "linked stylesheet, dark body, sticky player, and five <audio>", variant: "audio-linked-sticky" },
  {
    label: "linked stylesheet, dark html-only background, blurred sticky player, dynamic list, and 190 hidden <audio>",
    variant: "audio-linked-html-bg-list",
  },
];

for (const cfg of REALISTIC_AUDIO_PAGES) {
  test(`dark audio page (${cfg.label}) uses light overlay thumb, scrolls by wheel/keyboard/drag, and keeps audio playing`, async ({
    page,
  }) => {
    await installSignedWorkspaceRoutes(page);
    const { frame } = await openPreview(page, {
      width: 1280,
      height: 800,
      theme: "dark",
      variant: cfg.variant,
    });

    await expect
      .poll(() => frame.evaluate(() => document.documentElement.getAttribute("data-arc-overlay-scrollbar")), {
        timeout: 10_000,
      })
      .toBe("1");

    if (cfg.variant === "audio-linked-html-bg-list") {
      await expect
        .poll(() => frame.evaluate(() => document.querySelectorAll("#hidden-audio-bank audio").length), {
          timeout: 10_000,
        })
        .toBe(190);
    }

    // Native bar takes no room, and light thumb is chosen for the dark surface (poll past the 300ms colour transition).
    const barWidth = await frame.evaluate(() => window.innerWidth - document.documentElement.clientWidth);
    expect(barWidth).toBe(0);
    await expect.poll(() => thumbLuminance(frame), { timeout: 5_000 }).toMatchObject({ surface: "dark" });
    await expect
      .poll(async () => (await thumbLuminance(frame)).luminance, { timeout: 5_000 })
      .toBeGreaterThan(128);

    // Press play and confirm audio playback advances currentTime.
    await frame.locator('[data-play-btn="1"]').click();
    await expect
      .poll(
        () =>
          frame.evaluate(() => {
            const a = document.querySelector('[data-audio-player="0"]') as HTMLAudioElement | null;
            return a && !a.paused ? a.currentTime : 0;
          }),
        { timeout: 10_000 },
      )
      .toBeGreaterThan(0.05);

    const timeBeforeScroll = await frame.evaluate(
      () => (document.querySelector('[data-audio-player="0"]') as HTMLAudioElement).currentTime,
    );

    // 1. Scroll by wheel.
    const iframeBox = await page.locator('iframe[title="arrangement-notes.html"]').boundingBox();
    expect(iframeBox).not.toBeNull();
    await page.mouse.move(iframeBox!.x + iframeBox!.width / 2, iframeBox!.y + iframeBox!.height / 2);
    await page.mouse.wheel(0, 280);
    await expect.poll(() => frame.evaluate(() => window.scrollY), { timeout: 5_000 }).toBeGreaterThan(100);

    // 2. Scroll by keyboard.
    const afterWheelY = await frame.evaluate(() => window.scrollY);
    await frame.locator("h1").click();
    await page.keyboard.press("PageDown");
    await expect.poll(() => frame.evaluate(() => window.scrollY), { timeout: 5_000 }).toBeGreaterThan(afterWheelY);

    // 3. Scroll by dragging the vertical overlay thumb.
    const yTrackBox = await frame.locator('[data-arc-overlay-scrollbar-track="y"]').boundingBox();
    const yThumbBox = await frame
      .locator('[data-arc-overlay-scrollbar-track="y"] > [data-arc-overlay-scrollbar-thumb]')
      .boundingBox();
    expect(yTrackBox).not.toBeNull();
    expect(yThumbBox).not.toBeNull();
    const beforeDragY = await frame.evaluate(() => window.scrollY);
    const grabX = yTrackBox!.x + yTrackBox!.width / 2;
    const grabY = yThumbBox!.y + yThumbBox!.height / 2;
    await page.mouse.move(grabX, grabY);
    await page.mouse.down();
    await page.mouse.move(grabX, grabY + 180, { steps: 6 });
    await page.mouse.up();
    await expect.poll(() => frame.evaluate(() => window.scrollY), { timeout: 5_000 }).toBeGreaterThan(beforeDragY + 80);

    // Audio is still playing and currentTime continued advancing through all three scroll gestures.
    await expect
      .poll(
        () =>
          frame.evaluate(() => {
            const a = document.querySelector('[data-audio-player="0"]') as HTMLAudioElement | null;
            return { paused: a ? a.paused : true, time: a ? a.currentTime : 0 };
          }),
        { timeout: 5_000 },
      )
      .toMatchObject({ paused: false });
    const timeAfterScroll = await frame.evaluate(
      () => (document.querySelector('[data-audio-player="0"]') as HTMLAudioElement).currentTime,
    );
    expect(timeAfterScroll).toBeGreaterThan(timeBeforeScroll);
  });
}

test("does not show a sideways thumb on overflow-x: hidden pages with wide content", async ({ page }) => {
  const { frame } = await openPreview(page, {
    width: 1280,
    height: 800,
    theme: "dark",
    pageBg: "white",
    variant: "overflow-x-hidden",
  });
  await expect
    .poll(() => frame.evaluate(() => document.documentElement.getAttribute("data-arc-overlay-scrollbar")), {
      timeout: 10_000,
    })
    .toBe("1");

  await frame.evaluate(() => window.scrollTo({ top: 360, left: 0 }));
  await expect
    .poll(() =>
      frame.evaluate(() =>
        document.querySelector('[data-arc-overlay-scrollbar-track="y"]')?.getAttribute("data-visible"),
      ),
    )
    .toBe("1");

  const xState = await frame.evaluate(() => {
    const xTrack = document.querySelector('[data-arc-overlay-scrollbar-track="x"]') as HTMLElement | null;
    return {
      display: xTrack ? getComputedStyle(xTrack).display : null,
      visible: xTrack?.getAttribute("data-visible") ?? null,
      scrollX: window.scrollX,
    };
  });
  expect(xState.display).toBe("none");
  expect(xState.visible).toBe("0");
  expect(xState.scrollX).toBe(0);
});

test("preserves <noscript> in <head> and leading blank lines in <pre> without re-serializing", async ({ page }) => {
  const { frame } = await openPreview(page, {
    width: 1280,
    height: 800,
    theme: "dark",
    pageBg: "white",
    variant: "noscript-pre",
  });
  await expect
    .poll(() => frame.evaluate(() => document.documentElement.getAttribute("data-arc-overlay-scrollbar")), {
      timeout: 10_000,
    })
    .toBe("1");

  const check = await frame.evaluate(() => {
    const pre = document.querySelector('[data-leading-pre="1"]');
    return {
      bodyInnerText: document.body.innerText,
      preText: pre?.textContent ?? "",
    };
  });
  expect(check.bodyInnerText).not.toContain("Please enable JavaScript");
  expect(check.preText.startsWith("\nFirst pre line")).toBe(true);
});

test("declines activation (fails open) when html sets transform and breaks position: fixed", async ({ page }) => {
  const { frame } = await openPreview(page, {
    width: 1280,
    height: 800,
    theme: "dark",
    pageBg: "white",
    variant: "html-transform",
  });

  const state = await frame.evaluate(() => ({
    active: document.documentElement.getAttribute("data-arc-overlay-scrollbar"),
    tracks: document.querySelectorAll("[data-arc-overlay-scrollbar-track]").length,
    barWidth: window.innerWidth - document.documentElement.clientWidth,
  }));
  expect(state.active).toBeNull();
  expect(state.tracks).toBe(0);
  expect(state.barWidth).toBeGreaterThan(0);
});

test("picks thumb contrast from page background (white/unstyled, oklch, gradient, and dynamic after-load change) and keeps scroll and input on Arc theme switch", async ({
  page,
}) => {
  // 1. White (unstyled) page in dark Arc -> dark thumb (luminance < 128).
  const whiteInDark = await openPreview(page, { width: 1280, height: 800, theme: "dark", pageBg: "unset" });
  await expect
    .poll(() => whiteInDark.frame.evaluate(() => document.documentElement.getAttribute("data-arc-overlay-scrollbar")), {
      timeout: 10_000,
    })
    .toBe("1");
  const whiteThumb = await thumbLuminance(whiteInDark.frame);
  expect(whiteThumb.surface).toBe("light");
  expect(whiteThumb.luminance).toBeLessThan(128);

  // 2. Scroll and type inside the preview, then flip Arc's theme: iframe stays mounted, scroll and typed text survive.
  await whiteInDark.frame.getByLabel("Scratch note").fill("Keep bar 17 subtle");
  await whiteInDark.frame.evaluate(() => window.scrollTo({ top: 440, left: 0 }));
  await expect.poll(() => whiteInDark.frame.evaluate(() => window.scrollY)).toBeGreaterThan(400);

  await page.locator("[data-toggle-arc-theme]").click();
  await page.waitForTimeout(300);
  await page.locator("[data-toggle-arc-theme]").click();
  await page.waitForTimeout(300);

  const afterToggle = await whiteInDark.frame.evaluate(() => ({
    scrollY: window.scrollY,
    note: (document.querySelector('input[aria-label="Scratch note"]') as HTMLInputElement | null)?.value ?? "",
  }));
  expect(afterToggle.scrollY).toBeGreaterThan(400);
  expect(afterToggle.note).toBe("Keep bar 17 subtle");

  // 3. Background changed after load (white -> dark via body style) updates thumb tone to light thumb (poll past 300ms transition).
  await whiteInDark.frame.evaluate(() => {
    document.body.style.backgroundColor = "#181817";
    document.body.style.color = "#ecebe6";
  });
  await expect.poll(() => thumbLuminance(whiteInDark.frame), { timeout: 5_000 }).toMatchObject({ surface: "dark" });
  await expect
    .poll(async () => (await thumbLuminance(whiteInDark.frame)).luminance, { timeout: 5_000 })
    .toBeGreaterThan(128);

  // 4. Dark oklch() page in light Arc -> light thumb (luminance > 128; poll past the 300ms colour transition).
  const oklchInLight = await openPreview(page, {
    width: 1280,
    height: 800,
    theme: "light",
    variant: "oklch-dark",
  });
  await expect
    .poll(
      () => oklchInLight.frame.evaluate(() => document.documentElement.getAttribute("data-arc-overlay-scrollbar")),
      {
        timeout: 10_000,
      },
    )
    .toBe("1");
  await expect.poll(() => thumbLuminance(oklchInLight.frame), { timeout: 5_000 }).toMatchObject({ surface: "dark" });
  await expect
    .poll(async () => (await thumbLuminance(oklchInLight.frame)).luminance, { timeout: 5_000 })
    .toBeGreaterThan(128);

  // 5. Dark color(srgb ...) page in light Arc (handled via canvas) -> light thumb (luminance > 128).
  const srgbInLight = await openPreview(page, {
    width: 1280,
    height: 800,
    theme: "light",
    variant: "srgb-dark",
  });
  await expect
    .poll(() => srgbInLight.frame.evaluate(() => document.documentElement.getAttribute("data-arc-overlay-scrollbar")), {
      timeout: 10_000,
    })
    .toBe("1");
  await expect.poll(() => thumbLuminance(srgbInLight.frame), { timeout: 5_000 }).toMatchObject({ surface: "dark" });
  await expect
    .poll(async () => (await thumbLuminance(srgbInLight.frame)).luminance, { timeout: 5_000 })
    .toBeGreaterThan(128);

  // 6. Dark linear-gradient() page in light Arc -> light thumb (luminance > 128).
  const gradientInLight = await openPreview(page, {
    width: 1280,
    height: 800,
    theme: "light",
    variant: "gradient-dark",
  });
  await expect
    .poll(
      () => gradientInLight.frame.evaluate(() => document.documentElement.getAttribute("data-arc-overlay-scrollbar")),
      { timeout: 10_000 },
    )
    .toBe("1");
  await expect.poll(() => thumbLuminance(gradientInLight.frame), { timeout: 5_000 }).toMatchObject({ surface: "dark" });
  await expect
    .poll(async () => (await thumbLuminance(gradientInLight.frame)).luminance, { timeout: 5_000 })
    .toBeGreaterThan(128);
});

for (const theme of ["light", "dark"] as const) {
  test(`boxes that scroll by themselves get a quiet bar and keep their size (${theme} page)`, async ({ page }) => {
    const measure = (frame: Frame) =>
      frame.evaluate(() =>
        Array.from(document.querySelectorAll<HTMLElement>("[data-box]")).map((el) => [
          el.dataset.box,
          el.offsetWidth,
          el.offsetHeight,
          el.clientWidth,
          el.clientHeight,
          el.getBoundingClientRect().top,
        ]),
      );
    const { frame } = await openPreview(page, {
      width: 1280,
      height: 800,
      theme,
      pageBg: theme === "dark" ? "dark" : "white",
      variant: "inner-boxes",
    });
    await expect
      .poll(() => frame.evaluate(() => document.documentElement.getAttribute("data-arc-overlay-scrollbar-native")), {
        timeout: 10_000,
      })
      .toBe("1");
    const quiet = await measure(frame);
    expect(quiet).toHaveLength(4);
    const list = frame.locator('[data-box="list"]');
    const own = frame.locator('[data-box="own"]');
    const quietList = await list.screenshot();
    const quietOwn = await own.screenshot();

    await list.hover();
    await page.mouse.wheel(0, 80);
    await expect.poll(() => list.evaluate((el) => el.scrollTop), { timeout: 5_000 }).toBeGreaterThan(0);
    await list.evaluate((el) => el.scrollTo(0, 0));

    // With the browser's own bars back: the same sizes and places, another bar, and the box with its own unchanged.
    await frame.evaluate(() => document.documentElement.removeAttribute("data-arc-overlay-scrollbar-native"));
    expect(await measure(frame)).toEqual(quiet);
    expect((await list.screenshot()).equals(quietList)).toBe(false);
    expect((await own.screenshot()).equals(quietOwn)).toBe(true);
  });
}

for (const { name, variant } of [
  { name: "an ordinary page", variant: "default" },
  { name: "a page that reads from right to left", variant: "right-to-left" },
  { name: "a page whose own rules place and size every div", variant: "own-box-rules" },
] as const) {
  for (const axis of ["y", "x"] as const) {
    test(`the thumb moves with the page ${axis === "y" ? "down" : "sideways"}: ${name}`, async ({ page }) => {
      const { frame } = await openPreview(page, { width: 1280, height: 800, theme: "light", variant });
      await expect
        .poll(() => frame.evaluate(() => document.documentElement.getAttribute("data-arc-overlay-scrollbar")), {
          timeout: 10_000,
        })
        .toBe("1");
      await page.locator('iframe[title="arrangement-notes.html"]').hover();
      await expectThumbAt(frame, axis, 0);
      await wheelTo(page, frame, axis, 0.5);
      await expectThumbAt(frame, axis, 0.5);
      await wheelTo(page, frame, axis, 1);
      await expectThumbAt(frame, axis, 1);

      // Dragged from the end to the middle of its track, it stays under the pointer.
      const { place, room } = await readThumb(frame, axis);
      const thumb = await frame
        .locator(`[data-arc-overlay-scrollbar-track="${axis}"] > [data-arc-overlay-scrollbar-thumb]`)
        .boundingBox();
      expect(thumb).not.toBeNull();
      const [x, y] = [thumb!.x + thumb!.width / 2, thumb!.y + thumb!.height / 2];
      const by = room / 2 - place;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(axis === "x" ? x + by : x, axis === "y" ? y + by : y, { steps: 6 });
      await page.mouse.up();
      await expectThumbAt(frame, axis, 0.5);

      if (axis === "y") {
        await frame.locator("h1").click();
        await page.keyboard.press("End");
        await expectThumbAt(frame, axis, 1);
      }
    });
  }
}

const AFTER_PICTURES: ReadonlyArray<{
  name: string;
  width: number;
  height: number;
  theme: "light" | "dark";
  pageBg: "white" | "dark";
  expectedSurface: "light" | "dark";
  screenshot: string;
  runFullInteraction: boolean;
}> = [
  {
    name: "1280 light (white page)",
    width: 1280,
    height: 800,
    theme: "light",
    pageBg: "white",
    expectedSurface: "light",
    screenshot: "html-tab-scrollbar-1280-light.png",
    runFullInteraction: true,
  },
  {
    name: "1280 dark (white page in dark Arc)",
    width: 1280,
    height: 800,
    theme: "dark",
    pageBg: "white",
    expectedSurface: "light",
    screenshot: "html-tab-scrollbar-1280-dark.png",
    runFullInteraction: true,
  },
  {
    name: "390 dark (dark page in dark Arc)",
    width: 390,
    height: 844,
    theme: "dark",
    pageBg: "dark",
    expectedSurface: "dark",
    screenshot: "html-tab-scrollbar-390-dark.png",
    runFullInteraction: false,
  },
];

for (const cfg of AFTER_PICTURES) {
  test(`HTML preview overlay scrollbar works at ${cfg.name} under real CSP and saves after-picture`, async ({
    page,
  }) => {
    await mkdir(TEST_RESULTS_DIR, { recursive: true });
    const { frame } = await openPreview(page, {
      width: cfg.width,
      height: cfg.height,
      theme: cfg.theme,
      pageBg: cfg.pageBg,
    });

    await expect
      .poll(() => frame.evaluate(() => document.documentElement.getAttribute("data-arc-overlay-scrollbar")), {
        timeout: 10_000,
      })
      .toBe("1");

    await expect.poll(() => thumbLuminance(frame), { timeout: 5_000 }).toMatchObject({ surface: cfg.expectedSurface });
    if (cfg.expectedSurface === "light") {
      await expect
        .poll(async () => (await thumbLuminance(frame)).luminance, { timeout: 5_000 })
        .toBeLessThan(128);
    } else {
      await expect
        .poll(async () => (await thumbLuminance(frame)).luminance, { timeout: 5_000 })
        .toBeGreaterThan(128);
    }

    // No native scrollbar reserves horizontal layout space, and overlay tracks stay outside document.body.
    const layout = await frame.evaluate(() => ({
      innerWidth: window.innerWidth,
      clientWidth: document.documentElement.clientWidth,
      tracksInBody: document.body.querySelectorAll("[data-arc-overlay-scrollbar-track]").length,
      tracksInRoot: document.documentElement.querySelectorAll("[data-arc-overlay-scrollbar-track]").length,
    }));
    expect(layout.innerWidth).toBe(layout.clientWidth);
    expect(layout.tracksInBody).toBe(0);
    expect(layout.tracksInRoot).toBe(2);

    // Scroll mid-way so the vertical thumb fades in, verify visibility, and capture the after-picture.
    await frame.evaluate(() => {
      window.scrollTo({ top: 480, left: 0 });
    });
    await expect
      .poll(() =>
        frame.evaluate(() =>
          document.querySelector('[data-arc-overlay-scrollbar-track="y"]')?.getAttribute("data-visible"),
        ),
      )
      .toBe("1");
    // Wait for the 300ms opacity transition so the thumb is crisp in the screenshot (still well inside the 2s fade).
    await page.waitForTimeout(350);
    await page.screenshot({ path: path.join(TEST_RESULTS_DIR, cfg.screenshot) });

    if (!cfg.runFullInteraction) {
      await expect
        .poll(
          () =>
            frame.evaluate(() =>
              document.querySelector('[data-arc-overlay-scrollbar-track="y"]')?.getAttribute("data-visible"),
            ),
          { timeout: 4_000 },
        )
        .toBe("0");
      return;
    }

    // 1. Thumb fades out after 2 seconds idle.
    await expect
      .poll(
        () =>
          frame.evaluate(() =>
            document.querySelector('[data-arc-overlay-scrollbar-track="y"]')?.getAttribute("data-visible"),
          ),
        { timeout: 4_000 },
      )
      .toBe("0");

    // 2. Dragging the vertical thumb scrolls the page.
    await frame.evaluate(() => window.scrollTo({ top: 100, left: 0 }));
    await expect
      .poll(() =>
        frame.evaluate(() =>
          document.querySelector('[data-arc-overlay-scrollbar-track="y"]')?.getAttribute("data-visible"),
        ),
      )
      .toBe("1");
    const yTrackBox = await frame.locator('[data-arc-overlay-scrollbar-track="y"]').boundingBox();
    const yThumbBox = await frame
      .locator('[data-arc-overlay-scrollbar-track="y"] > [data-arc-overlay-scrollbar-thumb]')
      .boundingBox();
    expect(yTrackBox).not.toBeNull();
    expect(yThumbBox).not.toBeNull();
    const beforeDragY = await frame.evaluate(() => window.scrollY);
    const grabX = yTrackBox!.x + yTrackBox!.width / 2;
    const grabY = yThumbBox!.y + yThumbBox!.height / 2;
    await page.mouse.move(grabX, grabY);
    await page.mouse.down();
    await page.mouse.move(grabX, grabY + 220, { steps: 6 });
    await page.mouse.up();
    const afterDragY = await frame.evaluate(() => window.scrollY);
    expect(afterDragY).toBeGreaterThan(beforeDragY + 150);

    // 3. Keyboard scrolling still works, and vertical scrolling alone does not reveal the horizontal thumb.
    await frame.locator("h1").click();
    const beforeKeyY = await frame.evaluate(() => window.scrollY);
    await page.keyboard.press("PageDown");
    await expect.poll(() => frame.evaluate(() => window.scrollY), { timeout: 3_000 }).toBeGreaterThan(beforeKeyY);
    const xBeforeSideways = await frame.evaluate(() =>
      document.querySelector('[data-arc-overlay-scrollbar-track="x"]')?.getAttribute("data-visible"),
    );
    expect(xBeforeSideways).toBe("0");

    // 4. Sideways scrolling works and reveals the horizontal overlay thumb (poll for next-frame scroll event).
    await frame.evaluate(() => window.scrollTo({ top: window.scrollY, left: 260 }));
    await expect
      .poll(
        () =>
          frame.evaluate(() => ({
            scrollX: window.scrollX,
            xVisible: document.querySelector('[data-arc-overlay-scrollbar-track="x"]')?.getAttribute("data-visible"),
          })),
        { timeout: 5_000 },
      )
      .toMatchObject({ xVisible: "1" });
    expect(await frame.evaluate(() => window.scrollX)).toBeGreaterThan(100);
  });
}
