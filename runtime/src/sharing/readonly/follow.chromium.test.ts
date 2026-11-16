/**
 * A Live page in a real browser, through the real arm and route: Chromium
 * runs the page's one script under the page's own CSP (a hash that did not
 * match would leave a dead page, which jsdom cannot see), the page asks with
 * the version it holds and gets a 304 while nothing changed, follows a new
 * message at the bottom, offers New messages to a reader who scrolled up,
 * opens a shared file in the panel beside the chat, and says so when the copy
 * is ended. A shared PDF opens in Chromium's own viewer in the panel, full
 * screen on a phone, under the headers the route sends it with (Frank,
 * 2026-11-16), and its Download still downloads. Skipped, saying so, on a host
 * without Chromium.
 */

import fs from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../../a2a/a2a.test-helpers.js";
import { resetA2aPeerRateLimitsForTests } from "../../a2a/http/peer-rate-limit.js";
import type { ShareAuthority } from "../types.js";
import { createReadonlyShare, endReadonlyShare, refreshLiveReadonlyCopy } from "./arm.js";
import { readonlyHttpHandler, resetReadonlyPageCacheForTests, resetReadonlyReadLimitForTests } from "./route.js";
import type { TakeReadonlyDeps } from "./take.js";
import { READONLY_LIVE_POLL_MS, READONLY_VIEWER_SPLIT } from "./types.js";

// The test setup gives each run a home of its own, where Playwright's registry is empty; a development box keeps
// its browsers under the real user's home, and the image has its own under /opt.
process.env.PLAYWRIGHT_BROWSERS_PATH ??= path.join(os.userInfo().homedir, ".cache", "ms-playwright");
const { chromium } = await import("playwright-core");
const { resolvePdfChromium } = await import("../../workspaces/pdf-export/chromium-pdf.runtime.js");
const executablePath = resolvePdfChromium();

const ORIGIN = "https://p1.example";
const CHAT = "agent:general:dashboard:browser-followed-chat";
const PERSON: ShareAuthority = { kind: "operator", connection: { personDriven: true } };

let env: A2aTestEnvironment;
let server: Server;
let base: string;
let workspace: string;
let messages: unknown[];

const deps: TakeReadonlyDeps = {
  readMessages: async () => messages,
  secretValues: async () => [],
  agentMessages: () => "show",
  operatorName: () => "Frank",
  agentName: () => "Mai",
  chatTitle: () => "Spring shoot",
  workspaceRoot: async () => workspace,
  access: async () => undefined,
  panelFiles: () => [{ workspaceId: "ws-1", path: "docs/plan.md" }],
  admitFiles: async (picks) => [...picks],
};

/** A small, real PDF: one page saying `text`, with the byte offsets its cross-reference table needs. */
function onePagePdf(text: string): Buffer {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${`BT /F1 18 Tf 24 120 Td (${text}) Tj ET`.length} >>\nstream\nBT /F1 18 Tf 24 120 Td (${text}) Tj ET\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  // The binary comment every real PDF carries after its header, as bytes.
  const parts: Buffer[] = [Buffer.from("%PDF-1.4\n%"), Buffer.from([0xe2, 0xe3, 0xcf, 0xd3, 0x0a])];
  const offsets: number[] = [];
  let length = parts.reduce((sum, part) => sum + part.length, 0);
  for (const [index, body] of objects.entries()) {
    offsets.push(length);
    const chunk = Buffer.from(`${index + 1} 0 obj\n${body}\nendobj\n`, "latin1");
    parts.push(chunk);
    length += chunk.length;
  }
  const xref = [
    "xref",
    `0 ${objects.length + 1}`,
    "0000000000 65535 f ",
    ...offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n `),
    "trailer",
    `<< /Size ${objects.length + 1} /Root 1 0 R >>`,
    "startxref",
    String(length),
    "%%EOF",
    "",
  ].join("\n");
  parts.push(Buffer.from(xref, "latin1"));
  return Buffer.concat(parts);
}

function say(role: "user" | "assistant", text: string) {
  messages.push(role === "user" ? { role, content: text } : { role, content: [{ type: "text", text }] });
}

let clock = Date.now();
function tick(): number {
  clock += 1_000;
  return clock;
}

beforeEach(async () => {
  env = createA2aTestEnvironment("sharing-readonly-browser-");
  vi.stubEnv("PLAYER_ONE_GATEWAY_PUBLIC_URL", ORIGIN);
  resetA2aPeerRateLimitsForTests();
  resetReadonlyReadLimitForTests();
  resetReadonlyPageCacheForTests();
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "readonly-browser-ws-"));
  fs.mkdirSync(path.join(workspace, "docs"));
  fs.writeFileSync(path.join(workspace, "docs", "plan.md"), "# Shoot plan\n\n- crew at 7");
  fs.writeFileSync(path.join(workspace, "docs", "brief.pdf"), onePagePdf("Spring shoot brief"));
  messages = [];
  say("user", "Plan the shoot");
  for (let n = 1; n <= 30; n += 1) {
    say("assistant", `Earlier reply ${n}, long enough to take a line or two of the page on a narrow screen.`);
  }
  server = createServer((req, res) => {
    void readonlyHttpHandler(req, res).then((handled) => {
      if (!handled) {
        res.writeHead(418);
        res.end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  vi.unstubAllEnvs();
  env.dispose();
  fs.rmSync(workspace, { recursive: true, force: true });
});

const withChromium = executablePath ? describe : describe.skip;

withChromium(`a Live page in Chromium (${executablePath ? "found" : "skipped: no Chromium on this host"})`, () => {
  it("runs under its CSP, asks with a 304 while unchanged, follows at the bottom, offers New messages above, and stops when ended", async () => {
    const made = await createReadonlyShare(PERSON, { sessionKey: CHAT, live: true }, tick(), deps);
    if (!made.ok || !made.link) {
      throw new Error(`no copy: ${JSON.stringify(made)}`);
    }
    const pagePath = new URL(made.link).pathname;
    const shareId = made.view.shareId;
    const browser = await chromium.launch({ executablePath, headless: true, chromiumSandbox: false });
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 640 }, reducedMotion: "reduce" });
      const refused: string[] = [];
      page.on("console", (message) => {
        if (/Content Security Policy|Refused to/i.test(message.text())) {
          refused.push(message.text());
        }
      });
      const asked: number[] = [];
      page.on("response", (response) => {
        if (response.request().resourceType() === "fetch") {
          asked.push(response.status());
        }
      });
      await page.clock.install();
      await page.goto(`${base}${pagePath}`);
      // Waits read the page from here: Playwright's own waits run on animation frames, which the fake clock holds.
      await expect.poll(() => page.evaluate(() => document.querySelector(".follow .pill") !== null)).toBe(true);
      const atEnd = () =>
        page.evaluate(() => {
          const root = document.scrollingElement ?? document.documentElement;
          return root.scrollHeight - root.clientHeight - root.scrollTop <= 80;
        });
      const scrolled = () => page.evaluate(() => (document.scrollingElement ?? document.documentElement).scrollTop);
      const nextAsk = async () => {
        const before = asked.length;
        await page.clock.runFor(READONLY_LIVE_POLL_MS + 500);
        await expect.poll(() => asked.length, { timeout: 5_000 }).toBeGreaterThan(before);
      };

      // A Live page opens at the newest message, and taller than the screen.
      expect(await scrolled()).toBeGreaterThan(0);
      expect(await atEnd()).toBe(true);

      await nextAsk();
      expect(asked.at(-1)).toBe(304);

      say("assistant", "A reply the open page follows.");
      await refreshLiveReadonlyCopy(shareId, tick(), deps);
      await nextAsk();
      expect(asked.at(-1)).toBe(200);
      await expect
        .poll(() => page.evaluate(() => document.body.textContent?.includes("A reply the open page follows.")))
        .toBe(true);
      await expect.poll(atEnd).toBe(true);

      await page.evaluate(() => (document.scrollingElement ?? document.documentElement).scrollTo({ top: 0 }));
      say("assistant", "Another reply, while the reader is up the page.");
      await refreshLiveReadonlyCopy(shareId, tick(), deps);
      await nextAsk();
      await expect.poll(() => page.evaluate(() => document.querySelector(".follow .pill.on") !== null)).toBe(true);
      expect(await scrolled()).toBe(0);
      await page.evaluate(() => document.querySelector<HTMLButtonElement>(".follow .pill")?.click());
      await expect.poll(atEnd).toBe(true);

      // A shared file opens in the panel beside the chat, from its preview, under the same CSP.
      await page.evaluate(() => document.querySelector<HTMLAnchorElement>(".shared a[data-file]")?.click());
      await expect
        .poll(() => page.evaluate(() => document.querySelector(".viewer-body h1")?.textContent ?? ""))
        .toBe("Shoot plan");
      expect(await page.evaluate(() => document.body.classList.contains("viewing"))).toBe(true);
      await page.keyboard.press("Escape");
      await expect.poll(() => page.evaluate(() => document.querySelector<HTMLElement>(".viewer")?.hidden)).toBe(true);

      await endReadonlyShare(PERSON, { shareId }, tick());
      await nextAsk();
      expect(asked.at(-1)).toBe(404);
      await expect
        .poll(() => page.evaluate(() => document.querySelector(".follow .note")?.textContent ?? ""))
        .toBe("This share has ended. This page will not update again.");
      expect(await page.evaluate(() => document.body.textContent?.includes("Another reply"))).toBe(true);
      expect(refused).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);

  it("shows a shared PDF in Chromium's own viewer in the panel, full screen on a phone, and its Download downloads it", async () => {
    const withPdf: TakeReadonlyDeps = { ...deps, panelFiles: () => [{ workspaceId: "ws-1", path: "docs/brief.pdf" }] };
    const made = await createReadonlyShare(PERSON, { sessionKey: CHAT }, tick(), withPdf);
    if (!made.ok || !made.link) {
      throw new Error(`no copy: ${JSON.stringify(made)}`);
    }
    const browser = await chromium.launch({ executablePath, headless: true, chromiumSandbox: false });
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 740 }, reducedMotion: "reduce" });
      const refused: string[] = [];
      page.on("console", (message) => {
        if (/Content Security Policy|Refused to/i.test(message.text())) {
          refused.push(message.text());
        }
      });
      const downloads: string[] = [];
      page.on("download", (download) => downloads.push(download.suggestedFilename()));
      await page.goto(`${base}${new URL(made.link).pathname}`);
      const viewed = page.waitForResponse((response) => response.url().includes("/v/"));
      await page.locator(".shared a[data-file]").click();
      const answer = await viewed;
      expect(answer.status()).toBe(200);
      expect(answer.headers()["content-type"]).toBe("application/pdf");
      // What Chromium reports is the response its PDF viewer was handed, which keeps only the frame-ancestors
      // directive of the route's CSP; the route's own headers are pinned in follow.hostile.test.ts.
      expect(answer.headers()["content-security-policy"]).toBe("frame-ancestors 'self'");

      // The panel is the whole screen on a phone, and the viewer most of it.
      const panel = await page.locator(".viewer").boundingBox();
      expect(panel).toMatchObject({ x: 0, y: 0, width: 390, height: 740 });
      // A phone has no divider: the panel is the screen.
      expect(await page.locator(".viewer-split").isVisible()).toBe(false);
      const frameBox = await page.locator(".viewer-body .pdf iframe").boundingBox();
      expect(frameBox?.height ?? 0).toBeGreaterThan(500);

      // Chromium took the response into its PDF viewer: the frame is a PDF document (or holds the viewer's embed,
      // or the viewer's own frame), and nothing downloaded, which is what a browser with no viewer does.
      const frame = page.frames().find((candidate) => candidate.url().includes("/v/"));
      expect(
        frame,
        page
          .frames()
          .map((candidate) => candidate.url())
          .join(", "),
      ).toBeDefined();
      await page.waitForTimeout(2_000);
      const shots = process.env.READONLY_SCREENSHOT_DIR;
      if (shots) {
        await page.screenshot({ path: path.join(shots, "readonly-pdf-panel.png") });
      }
      const held = await frame?.evaluate(() => ({
        type: document.contentType,
        embed: document.querySelector("embed")?.getAttribute("type") ?? null,
      }));
      const frames = page.frames().map((candidate) => candidate.url());
      console.log(`readonly pdf viewer: ${JSON.stringify({ held, frames })}`);
      const viewer =
        held?.type === "application/pdf" ||
        held?.embed === "application/pdf" ||
        frames.some((url) => url.startsWith("chrome-extension://"));
      expect(viewer, JSON.stringify({ held, frames })).toBe(true);
      expect(await page.evaluate(() => navigator.pdfViewerEnabled)).toBe(true);
      expect(downloads).toEqual([]);

      // Download, beside the viewer, still downloads the file under its own name.
      const download = page.waitForEvent("download");
      await page.locator(".viewer-body a[download]").click();
      expect((await download).suggestedFilename()).toBe("brief.pdf");
      expect(refused).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);

  it("opens the panel beside the chat at the app's own share on a wide screen, and the divider drags it, under the page's CSP", async () => {
    const made = await createReadonlyShare(PERSON, { sessionKey: CHAT }, tick(), deps);
    if (!made.ok || !made.link) {
      throw new Error(`no copy: ${JSON.stringify(made)}`);
    }
    const browser = await chromium.launch({ executablePath, headless: true, chromiumSandbox: false });
    try {
      const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, reducedMotion: "reduce" });
      const refused: string[] = [];
      page.on("console", (message) => {
        if (/Content Security Policy|Refused to/i.test(message.text())) {
          refused.push(message.text());
        }
      });
      await page.goto(`${base}${new URL(made.link).pathname}`);
      await page.locator(".shared a[data-file]").click();
      await expect.poll(() => page.locator(".viewer-body h1").textContent()).toBe("Shoot plan");
      const panelWidth = async () => (await page.locator(".viewer").boundingBox())?.width ?? 0;
      // The app's share of the window, and the chat moves over for it rather than under it.
      expect(Math.abs((await panelWidth()) - 1400 * (READONLY_VIEWER_SPLIT.fallback / 100))).toBeLessThan(2);
      const padding = await page.evaluate(() => parseFloat(getComputedStyle(document.body).paddingRight));
      expect(Math.abs(padding - (await panelWidth()))).toBeLessThan(2);

      const split = await page.locator(".viewer-split").boundingBox();
      expect(split).not.toBeNull();
      await page.mouse.move((split?.x ?? 0) + (split?.width ?? 0) / 2, 450);
      await page.mouse.down();
      await page.mouse.move(700, 450, { steps: 6 });
      await page.mouse.up();
      expect(Math.abs((await panelWidth()) - 700)).toBeLessThan(3);
      expect(await page.evaluate((key) => localStorage.getItem(key), READONLY_VIEWER_SPLIT.key)).toBe("50");

      await page.locator(".viewer-split").focus();
      await page.keyboard.press("ArrowRight");
      expect(Math.abs((await panelWidth()) - 1400 * 0.48)).toBeLessThan(3);
      // The reader's width holds on their next visit.
      await page.reload();
      await page.locator(".shared a[data-file]").click();
      await expect.poll(panelWidth).toBeGreaterThan(600);
      expect(Math.abs((await panelWidth()) - 1400 * 0.48)).toBeLessThan(3);
      expect(refused).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 60_000);
});
