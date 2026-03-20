import { defineConfig } from "vite";
import react from "@vitejs/plugin-react-swc";
import path from "path";
import { componentTagger } from "lovable-tagger";
import fs from "fs";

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
  optimizeDeps: {
    exclude: [
      "@pipecat-ai/client-js",
      "@pipecat-ai/small-webrtc-transport",
    ],
  },
  server: {
    host: "0.0.0.0",
    port: 3248,
    https: process.env.VITE_NO_HTTPS ? undefined : loadDevCerts(mode),
    proxy: {
      "/api": {
        target: "http://127.0.0.1:18080",
        changeOrigin: true,
        secure: false,
      },
      "/voice-bot": {
        target: "http://127.0.0.1:7860",
        changeOrigin: true,
        secure: false,
        rewrite: (path) => path.replace(/^\/voice-bot/, ""),
      },
      "/voice-ws": {
        target: "http://127.0.0.1:7860",
        changeOrigin: true,
        secure: false,
        ws: true,
        rewrite: (path) => path.replace(/^\/voice-ws/, ""),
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
      events: path.resolve(__dirname, "./src/shims/events.ts"),
      "lodash/cloneDeep": path.resolve(__dirname, "./src/shims/lodash-cloneDeep.ts"),
    },
  },
}));
