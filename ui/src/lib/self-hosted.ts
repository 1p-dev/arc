/**
 * Pre-connection detection of a self-hosted Compose install.
 *
 * Two complementary signals tell the browser this is a self-hosted Compose
 * install before the WebSocket connects (where `fold.status` is unavailable):
 *
 * 1. `<meta name="player-one-deploy" content="compose">` injected into
 *    `index.html` by `ui/nginx/45-player-one-deploy-mode.sh` when the `ui`
 *    container has `PLAYER_ONE_DEPLOY=compose` (works even if the gateway has
 *    never answered a single request).
 * 2. `selfHosted: true` from `GET /api/auth/gateway-status`, remembered in
 *    `localStorage` so it survives a gateway outage or reload, and cleared if
 *    a hosted server answers without `selfHosted: true`.
 *
 * Hosted installs (including bare-metal and Kubernetes tenants) never set
 * `PLAYER_ONE_DEPLOY`, so this returns `false` and hosted copy stays untouched.
 */

const SELF_HOSTED_META_SELECTOR = 'meta[name="player-one-deploy"]';
const SELF_HOSTED_STORAGE_KEY = "aa:selfHosted";

let rememberedSelfHosted: boolean | null = null;

function readMetaSelfHosted(): boolean {
  if (typeof document === "undefined") return false;
  return (
    document.querySelector(SELF_HOSTED_META_SELECTOR)?.getAttribute("content") === "compose"
  );
}

function readStoredSelfHosted(): boolean {
  if (rememberedSelfHosted !== null) return rememberedSelfHosted;
  try {
    if (typeof localStorage !== "undefined") {
      rememberedSelfHosted = localStorage.getItem(SELF_HOSTED_STORAGE_KEY) === "1";
      return rememberedSelfHosted;
    }
  } catch {
    // Storage unavailable (private mode or sandboxed frame)
  }
  return false;
}

export function isSelfHostedInstall(): boolean {
  return readMetaSelfHosted() || readStoredSelfHosted();
}

export function recordSelfHosted(selfHosted: boolean): void {
  rememberedSelfHosted = selfHosted;
  try {
    if (typeof localStorage !== "undefined") {
      if (selfHosted) {
        localStorage.setItem(SELF_HOSTED_STORAGE_KEY, "1");
      } else {
        localStorage.removeItem(SELF_HOSTED_STORAGE_KEY);
      }
    }
  } catch {
    // Ignore storage failures
  }
}

export function resetSelfHostedForTests(): void {
  rememberedSelfHosted = null;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(SELF_HOSTED_STORAGE_KEY);
    }
  } catch {
    // Ignore storage failures
  }
}
