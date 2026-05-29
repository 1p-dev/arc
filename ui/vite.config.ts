import { defineConfig } from "vite";
import react from "@vitejs/plugin-react-swc";
import path from "path";
import { componentTagger } from "lovable-tagger";
import fs from "fs";

// Frank wanted version numbers back at the bottom of the site for
// debugging — inject the UI build version (package.json) + a short git
// SHA so the footer in Sidebar.tsx can render `ui v<x> · gw v<y>`
// without any runtime fetch. Gateway version is surfaced separately
// via the hello-ok handshake (useServerInfo) so we don't try to read
// it here.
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
} catch { /* best-effort, footer just hides commit */ }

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
      // Phase 49 (same-origin gateway proxy): the UI connects to
      // ws://<page-host>:3248/gateway and vite forwards the WS upgrade
      // to the openclaw gateway on loopback. Lets the dashboard work
      // from anywhere that can reach this dev server (Cloudflare Tunnel,
      // Tailscale, ngrok, LAN host).
      "/gateway": {
        target: "ws://127.0.0.1:19001",
        ws: true,
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/gateway/, ""),
      },
      // Gateway HTTP endpoints (chat attachments, branding favicons, etc.)
      // also flow through the same origin so the Bearer-token + CORS-free
      // fetch path is identical regardless of where the dashboard is opened.
      "/__jobs__": {
        target: "http://127.0.0.1:19001",
        changeOrigin: true,
      },
      "/__branding__": {
        target: "http://127.0.0.1:19001",
        changeOrigin: true,
      },
      "/__files__": {
        target: "http://127.0.0.1:19001",
        changeOrigin: true,
      },
      "/__avatars__": {
        target: "http://127.0.0.1:19001",
        changeOrigin: true,
      },
      // Node-RED editor + runtime — Phase 47 ships Node-RED on port 18811.
      // Proxy /red/* through vite so the iframe in /manage/automations can
      // embed it same-origin (avoids cross-origin iframe failures + WS
      // handshake issues for /red/comms). Without this, the editor loads
      // about:blank in the iframe even though Node-RED itself is healthy.
      "/red": {
        target: "http://127.0.0.1:18811",
        changeOrigin: true,
      },
      "/comms": {
        target: "ws://127.0.0.1:18811",
        ws: true,
        changeOrigin: true,
      },
      "/api": {
        target: "http://127.0.0.1:18080",
        changeOrigin: true,
        secure: false,
      },
      "/oauth/callback": {
        target: "https://openclaw.gateway",
        changeOrigin: true,
        secure: true,
      },
      "/plugin/team-orchestration/oauth/callback": {
        target: "https://openclaw.gateway",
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
  ].filter(Boolean),
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "@flowdown": path.resolve(__dirname, "../flowdown/lib"),
      events: path.resolve(__dirname, "./src/shims/events.ts"),
      "lodash/cloneDeep": path.resolve(__dirname, "./src/shims/lodash-cloneDeep.ts"),
    },
  },
}));
