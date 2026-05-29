/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_URL?: string;
  readonly VITE_AUTH_MODE?: string;
  readonly VITE_SIDECAR_URL?: string;
  readonly VITE_SITE_URL?: string;
  readonly VITE_APP_VERSION?: string;
  // Phase 48: optional dev-mode auto-login. When set, the UI pre-fills the
  // gateway URL/token so LAN visitors don't have to paste anything — open
  // the URL and you're in (subject to first-time device pairing approval).
  readonly VITE_GATEWAY_TOKEN?: string;
  readonly VITE_GATEWAY_URL_HINT?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

// Build-time constants injected by `define` in vite.config.ts. The
// version footer at the bottom of the sidebar reads these so we can
// answer "what build are we on?" without a runtime fetch.
declare const __APP_VERSION__: string;
declare const __APP_COMMIT__: string;
