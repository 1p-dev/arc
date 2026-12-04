/**
 * Pure HTML bootstrap injection and SHA-256 verification helpers for
 * CLIProxyAPI Management Center `v1.27.2` (A-1128-06 Step 4).
 *
 * Verified against `router-for-me/Cli-Proxy-API-Management-Center@v1.27.2`:
 * - `src/utils/constants.ts`: `STORAGE_KEY_AUTH = 'cli-proxy-auth'`
 * - `src/utils/encryption.ts`: `enc::v2::` + Base64(XOR(utf8(json), utf8('cli-proxy-api-webui::secure-storage|' + location.host)))
 * - `src/stores/useAuthStore.ts`: Zustand `persist` reads `localStorage['cli-proxy-auth']`
 *   and deletes both `cli-proxy-auth` and `isLoggedIn` unless `raw.startsWith('enc::v2::')`.
 */

import { createHash } from "node:crypto";
import { ROUTER_PANEL_PATH_PREFIX } from "../router-origin.js";
import { normalizePinnedSha256 } from "./config.js";

const MANAGEMENT_CENTER_ENC_PREFIX = "enc::v2::";
const MANAGEMENT_CENTER_SECRET_SALT = "cli-proxy-api-webui::secure-storage";

export function sha256Hex(buffer: Uint8Array): string {
  return createHash("sha256").update(buffer).digest("hex");
}

/**
 * Validates `observedHex` against an optional operator-pinned `management.html` SHA-256 digest.
 * - When `pinnedOverride` is provided, requires an exact 64-hex SHA-256 match (failing closed if malformed).
 * - When `pinnedOverride` is omitted, no digest pin is enforced (version-aware Open Management verifies
 *   router semver compatibility and structural HTML origin-isolation instead).
 */
export function isAllowedPanelSha256(observedHex: string, pinnedOverride?: string): boolean {
  const normalizedObserved = normalizePinnedSha256(observedHex);
  if (!normalizedObserved) {
    return false;
  }
  if (pinnedOverride === undefined) {
    return true;
  }
  const normalizedOverride = normalizePinnedSha256(pinnedOverride);
  if (!normalizedOverride) {
    return false;
  }
  return normalizedObserved === normalizedOverride;
}

/**
 * Exact byte-for-byte mirror of Management Center v1.27.2's `obfuscateData`
 * (`src/utils/encryption.ts`). Exported so unit tests can assert parity.
 */
export function obfuscateManagementCenterAuth(plaintext: string, host: string): string {
  const data = Buffer.from(plaintext, "utf8");
  const key = Buffer.from(`${MANAGEMENT_CENTER_SECRET_SALT}|${host}`, "utf8");
  const out = Buffer.allocUnsafe(data.length);
  for (let i = 0; i < data.length; i += 1) {
    out[i] = data[i] ^ key[i % key.length];
  }
  return `${MANAGEMENT_CENTER_ENC_PREFIX}${out.toString("base64")}`;
}

function safeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</gu, "\\u003c")
    .replace(/>/gu, "\\u003e")
    .replace(/&/gu, "\\u0026")
    .replace(/\u2028/gu, "\\u2028")
    .replace(/\u2029/gu, "\\u2029");
}

/**
 * Prepends a minimal inline `<script>` before Management Center's bundle that
 * seeds `localStorage['cli-proxy-auth']` (in Management Center's `enc::v2::`
 * format) and `localStorage['isLoggedIn'] = 'true'` with:
 * - `apiBase = location.origin + '/__router__/' + instanceId`
 * - `managementKey = <per-session csrfToken>` (never the real Vault key)
 */
export function injectRouterPanelBootstrap(html: string, params: { instanceId: string; csrfToken: string }): string {
  const prefix = `${ROUTER_PANEL_PATH_PREFIX}${params.instanceId}`;
  const bootstrapScript = `<script>(function(){try{var p=${safeInlineJson(prefix)};var k=${safeInlineJson(params.csrfToken)};var apiBase=window.location.origin+p;var payload=JSON.stringify({state:{apiBase:apiBase,managementKey:k,rememberPassword:true,serverVersion:null,serverBuildDate:null},version:0});var enc=new TextEncoder();var d=enc.encode(payload);var kb=enc.encode(${safeInlineJson(MANAGEMENT_CENTER_SECRET_SALT)}+"|"+window.location.host);var out=new Uint8Array(d.length);for(var i=0;i<d.length;i++){out[i]=d[i]^kb[i%kb.length];}var bin="";for(var j=0;j<out.length;j++){bin+=String.fromCharCode(out[j]);}localStorage.setItem("cli-proxy-auth",${safeInlineJson(MANAGEMENT_CENTER_ENC_PREFIX)}+btoa(bin));localStorage.setItem("isLoggedIn","true");}catch(_){}})();</script>`; // secret-scan-ok -- inline template serializing per-session CSRF token

  const headOpen = /<head(?:\s[^>]*)?>/iu.exec(html);
  if (headOpen) {
    const insertAt = headOpen.index + headOpen[0].length;
    return `${html.slice(0, insertAt)}${bootstrapScript}${html.slice(insertAt)}`;
  }
  const firstScript = /<script[\s>]/iu.exec(html);
  if (firstScript) {
    return `${html.slice(0, firstScript.index)}${bootstrapScript}${html.slice(firstScript.index)}`;
  }
  return `${bootstrapScript}${html}`;
}

/**
 * Same-origin client-side bounce after `/signin?code=...` sets the `SameSite=Strict`
 * session cookie. A client-initiated `location.replace` transitions out of the
 * cross-site navigation chain so Chromium/Firefox/Safari attach `SameSite=Strict`
 * immediately on the first GET of `/__router__/<instanceId>/`.
 */
export function renderSigninBounceHtml(instanceId: string): string {
  const target = `${ROUTER_PANEL_PATH_PREFIX}${instanceId}/`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>Opening router panel</title><script>window.location.replace(${safeInlineJson(target)});</script></head><body><noscript><p>JavaScript is required to open the router management panel.</p></noscript></body></html>`;
}
