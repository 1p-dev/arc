import { defineConfig } from "vite";
import react from "@vitejs/plugin-react-swc";
import path from "path";
import { componentTagger } from "lovable-tagger";
import { compression, defineAlgorithm } from "vite-plugin-compression2";
import fs from "fs";
import { constants as zlibConstants } from "node:zlib";
import { jsonSchemaStub } from "./src/components/ui-cards/host/gates/json-schema-stub-plugin";
import { pureSchemas } from "./src/components/ui-cards/host/gates/pure-schemas-plugin";
import { o3dvLocalLibs } from "./src/components/workspace/viewers/model/o3dv-libs-plugin";
import { bundleReport } from "./scripts/bundle-report";
import { vendorChunks } from "./scripts/vendor-chunks";

// Emit pre-compressed .gz and .br alongside each JS/CSS/HTML/SVG/JSON/wasm
// asset Vite produces. nginx serves them via gzip_static/brotli_static so the
// runtime container never burns CPU compressing on the fly, and we can crank
// brotli to its max quality (11) since it only runs at build time.
const PRECOMPRESS_INCLUDE = /\.(js|mjs|css|html|svg|json|wasm|txt|xml|map)$/i;

const pkgJson = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, "package.json"), "utf8"),
) as { version?: string };
let uiCommit = "";
try {
  const headPath = path.resolve(__dirname, "../.git/HEAD");
  if (fs.existsSync(headPath)) {
    const head = fs.readFileSync(headPath, "utf8").trim();
    const refMatch = head.match(/^ref:\s*(.+)$/);
    if (refMatch) {
      const refFile = path.resolve(__dirname, "../.git", refMatch[1]);
      if (fs.existsSync(refFile)) uiCommit = fs.readFileSync(refFile, "utf8").trim().slice(0, 7);
    } else {
      uiCommit = head.slice(0, 7);
    }
  }
} catch { /* missing .git — leave commit blank */ }

// When VITE_SIDECAR_URL points the dev UI at a REMOTE instance, the runtime
// proxies below must target that instance rather than the loopback runtime.
// (A deployed instance's login returns an empty gatewayUrl, so the UI falls
// back to wss://<dev-host>/ws — which has to reach the remote runtime.)
// Read it directly from the shell env or ui/.env so we don't need loadEnv here.
let remoteInstance = (process.env.VITE_SIDECAR_URL ?? "").trim();
if (!remoteInstance) {
  try {
    const envFile = path.resolve(__dirname, ".env");
    if (fs.existsSync(envFile)) {
      const m = fs.readFileSync(envFile, "utf8").match(/^\s*VITE_SIDECAR_URL\s*=\s*(.+?)\s*$/m);
      if (m) remoteInstance = m[1].trim().replace(/^["']|["']$/g, "");
    }
  } catch { /* ignore */ }
}
// http(s) origin for runtime HTTP routes; ws(s) origin for the runtime socket.
const gatewayHttpTarget = remoteInstance || "http://127.0.0.1:19001";
const gatewayWsTarget = remoteInstance ? remoteInstance.replace(/^http/i, "ws") : "ws://127.0.0.1:19001";

// Load dev certs only in development mode
const loadDevCerts = (mode: string) => {
  if (mode !== "development") return undefined;
  const keyPath = path.resolve(__dirname, "../dev-certs/_wildcard.localhost+1-key.pem");
  const certPath = path.resolve(__dirname, "../dev-certs/_wildcard.localhost+1.pem");
  if (!fs.existsSync(keyPath) || !fs.existsSync(certPath)) return undefined;
  return {
    key: fs.readFileSync(keyPath),
    cert: fs.readFileSync(certPath),
  };
};

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => ({
  define: {
    __APP_VERSION__: JSON.stringify(pkgJson.version || "dev"),
    __APP_COMMIT__: JSON.stringify(uiCommit),
  },
  optimizeDeps: {
    // Reachable only through a lazy route, so nothing in the eager graph
    // imports it. Vite's cold scan does follow dynamic imports and finds it,
    // but a server whose `node_modules/.vite` predates the import does not
    // have it in that cache: it gets discovered when a tab first navigates to
    // /automations, vite re-optimises, and the URL that tab already holds
    // (`react-masonry-css.js?v=<oldHash>`) answers 504 Outdated Optimize Dep
    // while every other dep on the page keeps working. Listing it here forces
    // it into the first optimise run whatever the cache state, so it can never
    // be a late discovery. Measured 2026-08-23: it is the only dependency any
    // lazy route introduces that the eager graph does not already pull in.
    // The file viewers are lazy too, and react-zoom-pan-pinch, plyr-react and
    // wavesurfer.js reach the page only through them. A late discovery of
    // react-zoom-pan-pinch re-optimised under an open tab, which then loaded
    // a second React from the new chunks and the image viewer threw "Cannot
    // read properties of null (reading 'useRef')" (2026-10-16). The 3D model
    // viewer's online-3d-viewer is the same case, and must be pre-bundled for
    // o3dvLocalLibs to rewrite its parser addresses in dev.
    include: ["react-masonry-css", "react-zoom-pan-pinch", "plyr-react", "wavesurfer.js", "online-3d-viewer"],
    exclude: [
      "@pipecat-ai/client-js",
      "@pipecat-ai/small-webrtc-transport",
    ],
  },
  server: {
    host: "0.0.0.0",
    port: 3248,
    // Trust any Host header so Cloudflare quick tunnels (URL rotates each
    // restart), Tailscale, ngrok, and LAN IPs all reach the dev server
    // without manual allowlist edits. Safe for a dev server.
    allowedHosts: true,
    https: process.env.VITE_NO_HTTPS ? undefined : loadDevCerts(mode),
    proxy: {
      // Runtime WebSocket. A deployed instance's login returns an empty
      // gatewayUrl, so the UI connects to wss://<dev-host>/ws -- forward that
      // to the runtime (the remote instance when VITE_SIDECAR_URL is set,
      // otherwise the loopback runtime).
      "/ws": {
        target: gatewayWsTarget,
        ws: true,
        changeOrigin: true,
        secure: true,
      },
      // Phase 49 (same-origin runtime proxy): the UI connects to
      // ws://<page-host>:3248/gateway and vite forwards the WS upgrade
      // to the 1p gateway on loopback. Lets the dashboard work
      // from anywhere that can reach this dev server (Cloudflare Tunnel,
      // Tailscale, ngrok, LAN host).
      "/gateway": {
        target: "ws://127.0.0.1:19001",
        ws: true,
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/gateway/, ""),
      },
      // Runtime HTTP endpoints (chat attachments, branding favicons, etc.)
      // also flow through the same origin so the Bearer-token + CORS-free
      // fetch path is identical regardless of where the dashboard is opened.
      "/__jobs__": {
        target: gatewayHttpTarget,
        changeOrigin: true,
        secure: true,
      },
      "/__branding__": {
        target: gatewayHttpTarget,
        changeOrigin: true,
        secure: true,
      },
      "/__files__": {
        target: gatewayHttpTarget,
        changeOrigin: true,
        secure: true,
      },
      // An Arc app's own web manifest and icon, for installing it (runtime/src/apps/app-install.ts).
      "/__apps__": {
        target: gatewayHttpTarget,
        changeOrigin: true,
        secure: true,
      },
      "/__avatars__": {
        target: gatewayHttpTarget,
        changeOrigin: true,
        secure: true,
      },
      // A coding harness's MCP endpoint (private-repo/1p/plans/easy-mcp/PLAN.md), so the
      // setup lines the API keys page shows work against the dev server too.
      "/mcp": {
        target: gatewayHttpTarget,
        changeOrigin: true,
        secure: true,
      },
      // The runtime's auth and admin HTTP API, including the platform
      // sign-in's start and callback legs, which the browser follows as
      // top-level navigations through this same proxy.
      "/api": {
        target: gatewayHttpTarget,
        changeOrigin: true,
        secure: true,
      },
      "/oauth/callback": {
        target: "https://player-one.gateway",
        changeOrigin: true,
        secure: true,
      },
      "/plugin/team-orchestration/oauth/callback": {
        target: "https://player-one.gateway",
        changeOrigin: true,
        secure: true,
      },
    },
    hmr: {
      overlay: false,
    },
  },
  plugins: [
    react(),
    mode === "development" && componentTagger(),
    // The cards chunk leaves out zod-to-json-schema, which only generates a catalogue schema the cards never ask for
    // (src/components/ui-cards/host/json-schema-stub.ts).
    jsonSchemaStub(),
    // ... and the schemas web_core builds at its top level that the cards never read
    // (src/components/ui-cards/host/gates/pure-schemas-plugin.ts).
    pureSchemas(),
    // The 3D model viewer's CAD parsers, served from the UI's own origin instead of jsDelivr
    // (src/components/workspace/viewers/model/o3dv-libs.ts).
    o3dvLocalLibs(),
    // Pre-compress text assets at build time. brotli wins ~20% over gzip on
    // JS bundles; gzip remains as a fallback for any client that doesn't
    // negotiate br. Both files are written next to the original asset; the
    // runtime nginx selects via brotli_static / gzip_static.
    mode !== "development" && compression({
      include: PRECOMPRESS_INCLUDE,
      threshold: 1024,
      // vite-plugin-compression2 (vs the legacy vite-plugin-compression) ditched
      // `algorithm:` + `compressionOptions:` in favour of `algorithms:` holding
      // `defineAlgorithm(name, options)` results. brotli params: key is the
      // param-id (BROTLI_PARAM_QUALITY = 1), value is the level (11 = max).
      // Earlier this was written `{ [11]: 11 }` — that used the level as the
      // id, and node's zlib rejected it with ERR_BROTLI_INVALID_PARAM at build.
      algorithms: [
        defineAlgorithm("brotliCompress", {
          params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
        }),
      ],
      deleteOriginalAssets: false,
    }),
    mode !== "development" && compression({
      include: PRECOMPRESS_INCLUDE,
      threshold: 1024,
      algorithms: [defineAlgorithm("gzip", { level: 9 })],
      deleteOriginalAssets: false,
    }),
    // What the build ships, chunk by chunk, and each page's first load: only when asked for, written outside dist/
    // (scripts/bundle-report.ts).
    process.env.BUNDLE_REPORT ? bundleReport(process.env.BUNDLE_REPORT, process.env.BUNDLE_REPORT_BASE) : null,
  ].filter(Boolean),
  experimental: {
    // Every URL the bundle builds for its own files resolves from the file that asks for it, never from the page:
    // lazy chunks and their preloads (`new URL(dep, import.meta.url)`), CSS `url()`s, imported images, fonts and
    // workers. Where index.html points at a UI asset origin (runtime/src/gateway/control-ui-asset-origin.ts), the
    // whole bundle then follows the entry script there. index.html itself keeps absolute `/assets/` paths: it is
    // served at every route of the app (/chat/<id>), where a relative path would miss, and the runtime rewrites
    // exactly those.
    renderBuiltUrl: (_filename: string, { hostType }: { hostType: "js" | "css" | "html" }) =>
      hostType === "html" ? undefined : { relative: true },
  },
  build: {
    rollupOptions: {
      output: {
        // The third-party code the entry loads, in three chunks that stay cached across deploys of the app's own
        // code (scripts/vendor-chunks.ts). Libraries only lazy pages use stay with those pages.
        manualChunks: vendorChunks(),
        // Folds the smallest shared chunks into their neighbours, so a page's first load is fewer files. Rollup merges
        // what has nowhere else to go into the entry, so a higher threshold grows every first load; the thresholds
        // measured are in engram 2026-11-15-bundle-chunks.
        experimentalMinChunkSize: 4_000,
      },
    },
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "@flowdown": path.resolve(__dirname, "../runtime/src/flowdown/lib"),
      // The chat card catalogue (runtime/src/canon/a2ui-chat-catalogue.mjs, zero imports): the renderer draws from the same file the validator checks.
      "@canon": path.resolve(__dirname, "../runtime/src/canon"),
      events: path.resolve(__dirname, "./src/shims/events.ts"),
      "lodash/cloneDeep": path.resolve(__dirname, "./src/shims/lodash-cloneDeep.ts"),
    },
  },
}));
