import { Download, Maximize2, MoreVertical, RefreshCw } from "lucide-react";
import { ThemeProvider } from "next-themes";
/* eslint-disable react-refresh/only-export-components */
/**
 * Visual & Playwright fixture for the HTML file preview scrollbar: mounts the real `FileViewer` (`HtmlPreview`) inside
 * a realistic side-tab-beside-chat shell (full-width on phone viewports) with neutral sample HTML taller and wider than
 * the tab. Served by Vite at `/dev-cards/gallery-html-preview-scrollbar.html`.
 *
 * Query parameters:
 * - `theme=light|dark` (Arc's shell theme, default: `dark`)
 * - `pageBg=white|dark|unset` (the HTML file's own background, independent of Arc's theme; default: `white`)
 * - `variant=default|custom-scrollbar|linked-custom-scrollbar|google-fonts|inline-script|overflow-x-hidden|noscript-pre|oklch-dark|gradient-dark|html-transform|inner-boxes|right-to-left|own-box-rules|audio-inline-no-head|audio-linked-sticky|audio-linked-html-bg-list`
 */
import { StrictMode, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import "../src/index.css";
import FileViewer from "../src/components/workspace/FileViewer";

const params = new URLSearchParams(window.location.search);
const initialTheme: "light" | "dark" = params.get("theme") === "light" ? "light" : "dark";
const pageBgParam = params.get("pageBg") ?? "white";
const pageBg: "white" | "dark" | "unset" =
  pageBgParam === "dark" ? "dark" : pageBgParam === "unset" ? "unset" : "white";
const variant = params.get("variant") ?? "default";

const WORKSPACE_RESOLVER_VARIANTS = new Set([
  "linked-custom-scrollbar",
  "linked-plain-scrollbar",
  "linked-plain-plus-google-fonts",
  "linked-own-origin-route",
  "audio-inline-no-head",
  "audio-linked-sticky",
  "audio-linked-html-bg-list",
]);

const AUDIO_WORKSPACE_VARIANTS = new Set(["audio-inline-no-head", "audio-linked-sticky", "audio-linked-html-bg-list"]);

function buildAudioPageHtml(kind: string): string {
  const cards = Array.from({ length: 18 }, (_, i) => {
    const n = i + 1;
    return `
      <section class="track-card">
        <h2>Session ${n}: Neutral studio take</h2>
        <p>Check transition pacing and room balance across studio monitors before exporting section ${n}.</p>
      </section>`;
  }).join("\n");

  if (kind === "audio-inline-no-head") {
    // Shape 1: styles in the page, dark background on body, six <audio controls>, linked script, no <head> or <body> tags.
    const players = Array.from(
      { length: 6 },
      (_, i) =>
        `<div class="player-row"><span>Take ${i + 1}</span><audio controls preload="auto" data-audio-player="${i}" src="audio/clip.wav"></audio></div>`,
    ).join("\n");
    return `<style>
      * { box-sizing: border-box; }
      body { margin: 0; padding: 24px 28px 48px; background: #141418; color: #ececf0; font-family: ui-sans-serif, system-ui, sans-serif; line-height: 1.55; }
      h1 { margin: 0 0 12px; font-size: 20px; }
      .toolbar { display: flex; gap: 10px; align-items: center; margin-bottom: 16px; }
      .play-btn { padding: 6px 14px; border-radius: 8px; border: 1px solid #3c3d46; background: #262730; color: #f4f4f6; cursor: pointer; }
      .player-row { display: flex; align-items: center; gap: 12px; margin-bottom: 10px; padding: 10px 12px; border-radius: 10px; background: #1e1f26; border: 1px solid #2e303a; }
      .track-card { margin-bottom: 12px; padding: 14px 16px; border-radius: 10px; background: #1c1d24; border: 1px solid #2b2d36; }
      .track-card h2 { margin: 0 0 6px; font-size: 15px; }
      .track-card p { margin: 0; font-size: 13px; color: #a7a9b4; }
    </style>
    <h1>Inline styles audio review</h1>
    <div class="toolbar"><button type="button" class="play-btn" data-play-btn="1">Play track</button><span data-play-status="1">Stopped</span></div>
    ${players}
    ${cards}
    <script src="scripts/audio-page.js"></script>`;
  }

  if (kind === "audio-linked-sticky") {
    // Shape 2: linked stylesheet, dark background on body, sticky player at top, five <audio>, linked script.
    const players = Array.from(
      { length: 5 },
      (_, i) =>
        `<div class="player-row"><span>Stem ${i + 1}</span><audio controls preload="auto" data-audio-player="${i}" src="audio/clip.wav"></audio></div>`,
    ).join("\n");
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Sticky audio deck</title>
  <link rel="stylesheet" href="styles/sticky-player.css" />
</head>
<body>
  <header class="sticky-bar">
    <strong>Sticky player</strong>
    <button type="button" class="play-btn" data-play-btn="1">Play track</button>
    <span data-play-status="1">Stopped</span>
  </header>
  <main class="content">
    <h1>Linked sheet sticky audio deck</h1>
    ${players}
    ${cards}
  </main>
  <script src="scripts/audio-page.js"></script>
</body>
</html>`;
  }

  // Shape 3: linked stylesheet, dark background on html ONLY (none on body), sticky blurred player, script-populated list + 190 hidden <audio preload="none">.
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Dynamic audio library</title>
  <link rel="stylesheet" href="styles/html-bg-player.css" />
</head>
<body>
  <header class="sticky-blur">
    <strong>Blurred sticky player</strong>
    <button type="button" class="play-btn" data-play-btn="1">Play track</button>
    <span data-play-status="1">Stopped</span>
  </header>
  <main class="content">
    <h1>Dynamic library on html dark surface</h1>
    <audio preload="auto" data-audio-player="0" src="audio/clip.wav"></audio>
    <ul id="track-list" class="track-list"></ul>
    <div id="hidden-audio-bank" hidden></div>
  </main>
  <script src="scripts/library-page.js"></script>
</body>
</html>`;
}

function buildSampleHtml(bgMode: "white" | "dark" | "unset", kind: string): string {
  if (AUDIO_WORKSPACE_VARIANTS.has(kind)) {
    return buildAudioPageHtml(kind);
  }

  const dark = bgMode === "dark" || kind === "oklch-dark" || kind === "srgb-dark" || kind === "gradient-dark";
  let bodyBgRule = bgMode === "unset" ? "" : `background: ${dark ? "#181817" : "#ffffff"};`;
  if (kind === "oklch-dark") {
    bodyBgRule = "background-color: oklch(0.2 0.02 260);";
  } else if (kind === "srgb-dark") {
    bodyBgRule = "background-color: color(srgb 0.08 0.08 0.1);";
  } else if (kind === "gradient-dark") {
    bodyBgRule = "background: linear-gradient(180deg, #111111, #222222);";
  }
  const surface = dark ? "#242422" : "#f5f4f0";
  const border = dark ? "#333230" : "#e5e3dc";
  const fg = dark ? "#ecebe6" : "#22211e";
  const muted = dark ? "#a7a6a2" : "#646360";

  const customCss =
    kind === "custom-scrollbar"
      ? `::-webkit-scrollbar { width: 10px; height: 10px; }
         ::-webkit-scrollbar-thumb { background: #6b7280; border-radius: 5px; }`
      : "";

  const overflowXHiddenCss = kind === "overflow-x-hidden" ? "body { overflow-x: hidden; }" : "";
  const htmlTransformCss = kind === "html-transform" ? "html { transform: translateZ(0); }" : "";

  const ownBoxRulesCss =
    kind === "own-box-rules"
      ? `div { top: 90px !important; left: 90px !important; width: 30px !important; height: 30px !important; min-width: 60px !important; }
         div.wide-strip { width: 1400px !important; }`
      : "";

  const linkedCssTag =
    kind === "linked-custom-scrollbar"
      ? `<link rel="stylesheet" href="styles/custom-scrollbar.css">`
      : kind === "linked-plain-scrollbar"
        ? `<link rel="stylesheet" href="styles/plain.css">`
        : kind === "linked-plain-plus-google-fonts"
          ? `<link rel="stylesheet" href="styles/plain.css"><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600&display=swap">`
          : kind === "linked-own-origin-route"
            ? `<link rel="stylesheet" href="${new URL("/oauth/finish", window.location.origin).href}">`
            : kind === "google-fonts"
              ? `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600&display=swap">`
              : "";

  const inlineScript =
    kind === "inline-script"
      ? `<script>document.documentElement.setAttribute("data-inline-script-ran", "1");</script>`
      : "";

  const noscriptHead = kind === "noscript-pre" ? "<noscript>Please enable JavaScript</noscript>" : "";
  const preBlock = kind === "noscript-pre" ? `<pre data-leading-pre="1">\n\nFirst pre line\nSecond pre line</pre>` : "";

  const innerBoxes =
    kind === "inner-boxes"
      ? `<div data-box="list" style="height:120px;overflow:auto">${"<p>A line of a box that scrolls by itself.</p>".repeat(12)}</div>
  <pre data-box="code" style="overflow:auto">${"const take = 1; ".repeat(120)}</pre>
  <textarea data-box="note" rows="3">${"A longer note.\n".repeat(12)}</textarea>
  <div data-box="own" style="height:60px;overflow:auto;scrollbar-width:thin;scrollbar-color:#c2410c #fed7aa">${"Its own bar. ".repeat(200)}</div>`
      : "";

  const sections = Array.from({ length: 16 }, (_, i) => {
    const n = i + 1;
    return `
      <section class="card">
        <h2>Section ${n}: Audio mix &amp; arrangement notes</h2>
        <p>Keep the intro motif subtle and warm before the main percussion enters. Trim low-mid resonance around 280 Hz so the room tone stays clean across monitors and headphones.</p>
        <p>Compare take ${n}A against take ${n}B at matched loudness, and mark transitions that need tighter phrasing in the next pass.</p>
      </section>`;
  }).join("\n");

  return `<!doctype html>
<html lang="en"${kind === "right-to-left" ? ' dir="rtl"' : ""}>
<head>
  <meta charset="utf-8" />
  <title>Arrangement notes</title>
  ${noscriptHead}
  ${linkedCssTag}
  <style>
    * { box-sizing: border-box; }
    ${htmlTransformCss}
    body {
      margin: 0;
      padding: 24px 28px 40px;
      ${bodyBgRule}
      color: ${fg};
      font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
      line-height: 1.6;
    }
    ${overflowXHiddenCss}
    h1 { margin: 0 0 8px; font-size: 22px; font-weight: 600; }
    .lead { margin: 0 0 16px; color: ${muted}; font-size: 14px; }
    .note-input {
      display: block;
      width: 100%;
      max-width: 360px;
      margin: 0 0 16px;
      padding: 6px 10px;
      border-radius: 8px;
      border: 1px solid ${border};
      background: ${surface};
      color: ${fg};
      font-size: 13px;
    }
    .card {
      background: ${surface};
      border: 1px solid ${border};
      border-radius: 12px;
      padding: 16px 18px;
      margin-bottom: 14px;
    }
    .card h2 { margin: 0 0 8px; font-size: 15px; font-weight: 600; }
    .card p { margin: 0 0 8px; font-size: 14px; color: ${muted}; }
    .card p:last-child { margin-bottom: 0; }
    .wide-strip {
      width: 1400px;
      background: ${surface};
      border: 1px solid ${border};
      border-radius: 12px;
      padding: 12px 16px;
      margin-bottom: 16px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      white-space: nowrap;
      color: ${fg};
    }
    ${customCss}
    ${ownBoxRulesCss}
  </style>
  ${inlineScript}
</head>
<body>
  <h1>Arrangement notes</h1>
  <p class="lead">Neutral sample HTML page for previewing scrollbar behaviour beside chat.</p>
  ${preBlock}
  ${innerBoxes}
  <input class="note-input" type="text" aria-label="Scratch note" placeholder="Add a quick note" />
  <div class="wide-strip" data-wide-strip="1">Track 01: Intro Pad | Track 02: Felt Piano | Track 03: Sub Bass | Track 04: Rimshot Loop | Track 05: Ambient Texture | Track 06: Lead Motif | Track 07: Bus Reverb | Track 08: Master Limiter</div>
  ${sections}
</body>
</html>`;
}

const SAMPLE_HTML = buildSampleHtml(pageBg, variant);

function Gallery() {
  const [arcTheme, setArcTheme] = useState<"light" | "dark">(initialTheme);

  // Matches FilePreviewPane.tsx:268-288: rewrites relative workspace assets into signed-style `/__jobs__/workspace-file` URLs on `'self'`.
  const workspaceResolver = useMemo(() => {
    if (!WORKSPACE_RESOLVER_VARIANTS.has(variant)) {
      return undefined;
    }
    return {
      baseDir: "studio",
      onOpenPath: () => {},
      resolveAssetUrl: async (assetPath: string) => {
        const u = new URL("/__jobs__/workspace-file", window.location.origin);
        u.searchParams.set("workspaceId", "ws-demo");
        u.searchParams.set("path", assetPath);
        u.searchParams.set("expires", String(Math.floor(Date.now() / 1000) + 3600));
        u.searchParams.set("deviceId", "dev-demo");
        u.searchParams.set("sig", "0000000000000000000000000000000000000000000000000000000000000000");
        return u.toString();
      },
    };
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", arcTheme === "dark");
  }, [arcTheme]);

  useEffect(() => {
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => document.body.setAttribute("data-gallery-ready", "true"));
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  return (
    <ThemeProvider attribute="class" forcedTheme={arcTheme} enableSystem={false}>
      <div className="flex h-screen w-screen overflow-hidden bg-background text-foreground">
        {/* Side tab column (full width on phone, split 50/50 beside chat on desktop) */}
        <section className="flex h-full min-h-0 flex-1 flex-col border-r border-border bg-card">
          <header className="flex h-11 shrink-0 items-center justify-between border-b border-border px-3 text-xs text-muted-foreground">
            <span className="truncate font-medium text-foreground">arrangement-notes.html</span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                data-toggle-arc-theme=""
                onClick={() => setArcTheme((prev) => (prev === "dark" ? "light" : "dark"))}
                className="rounded-md px-2 py-1 text-[11px] hover:bg-accent"
              >
                {arcTheme === "dark" ? "Dark" : "Light"}
              </button>
              <span className="flex h-7 w-7 items-center justify-center rounded-md">
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              </span>
              <span className="flex h-7 w-7 items-center justify-center rounded-md">
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
              </span>
              <span className="flex h-7 w-7 items-center justify-center rounded-md">
                <MoreVertical className="h-3.5 w-3.5" aria-hidden="true" />
              </span>
              <span className="flex h-7 w-7 items-center justify-center rounded-md">
                <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />
              </span>
            </div>
          </header>
          <div className="min-h-0 flex-1">
            <FileViewer
              content={SAMPLE_HTML}
              mimeType="text/html"
              fileName="arrangement-notes.html"
              mdLinkResolver={workspaceResolver}
              className="h-full"
            />
          </div>
        </section>

        {/* Chat column shown beside the tab on desktop */}
        <aside className="hidden h-full min-h-0 flex-1 flex-col justify-between bg-background p-6 md:flex">
          <div className="mx-auto flex w-full max-w-xl flex-col gap-4 pt-6 text-sm">
            <div className="space-y-2 text-foreground/90">
              <p>I put the arrangement notes and loudness targets into the HTML preview beside the chat.</p>
              <p className="text-muted-foreground">
                Each section compares two takes and calls out where the transition needs tighter phrasing.
              </p>
            </div>
            <div className="ml-auto max-w-md rounded-2xl bg-secondary px-4 py-2.5 text-foreground">
              Looks clear — let&rsquo;s start with the intro motif and keep the percussion subtle until bar 17.
            </div>
          </div>
          <div className="mx-auto w-full max-w-xl rounded-2xl border border-border bg-card px-4 py-3 text-sm text-muted-foreground">
            Write a message…
          </div>
        </aside>
      </div>
    </ThemeProvider>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);
