/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_PLAYER_ONE_AUTH_URL?: string;
  // Legacy deployment alias for VITE_PLAYER_ONE_AUTH_URL.
  readonly VITE_SIDECAR_URL?: string;
  readonly VITE_SITE_URL?: string;
  readonly VITE_APP_VERSION?: string;
  // Phase 48: optional dev-mode auto-login. When set, the UI pre-fills the
  // runtime URL/token so LAN visitors don't have to paste anything — open
  // the URL and you're in (subject to first-time device pairing approval).
  readonly VITE_GATEWAY_TOKEN?: string;
  readonly VITE_GATEWAY_URL_HINT?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

declare const __APP_VERSION__: string;
declare const __APP_COMMIT__: string;
