/**
 * The web UI's fingerprinted `/assets/*` files served from another origin, a
 * shared CDN (`PLAYER_ONE_UI_ASSET_ORIGIN`, or `gateway.controlUi.assetOrigin`
 * for a self-hoster; the environment wins). Only the host changes:
 * `https://<install>/assets/vendor-react-d3XmftN4.js` becomes
 * `https://ui-edge.example.com/assets/vendor-react-d3XmftN4.js`. One cache
 * serves every install, and a new build gets new names.
 *
 * This module holds the pure parts: reading the setting, finding the build's
 * entry script and rewriting index.html. Whether the origin is used at all is
 * decided by its check (control-ui-asset-origin-check.ts); unset or failing,
 * index.html, its CSP and its ETag are exactly what they were before.
 */

export const UI_ASSET_ORIGIN_ENV = "PLAYER_ONE_UI_ASSET_ORIGIN";

const DNS_HOSTNAME = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

export type UiAssetOriginParse = { ok: true; origin: string } | { ok: false; reason: string };

/**
 * An origin only: `https://host[:port]`, nothing after it, not even a slash.
 * The value goes into a CSP source list and into every asset URL of
 * index.html, so anything that is not exactly its own origin is refused rather
 * than tidied: a path would be dropped by the CSP and kept by the rewrite, and
 * the two would disagree.
 */
export function parseUiAssetOrigin(raw: string): UiAssetOriginParse {
  const value = raw.trim();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, reason: "not a URL" };
  }
  if (url.protocol !== "https:") {
    return { ok: false, reason: "not https" };
  }
  if (url.username || url.password) {
    return { ok: false, reason: "carries credentials" };
  }
  // The URL parser takes `;`, `,` and quotes in a host (`https://a.com;x` is an origin to it), and each of those
  // would end or split a CSP source list. Only a DNS name of letters, digits, hyphens and dots is an asset origin.
  if (!DNS_HOSTNAME.test(url.hostname)) {
    return { ok: false, reason: "host is not a plain DNS name" };
  }
  if (value !== url.origin) {
    return { ok: false, reason: "not an origin alone (no path, query, trailing slash or upper case)" };
  }
  return { ok: true, origin: url.origin };
}

export type UiAssetOriginSetting =
  | { kind: "unset" }
  | { kind: "set"; origin: string; source: "env" | "config" }
  | { kind: "invalid"; source: "env" | "config"; reason: string };

/**
 * The environment wins when it holds anything at all. An invalid value there
 * turns the feature off rather than falling through to the config's value: the
 * environment was meant to decide, and a typo should not quietly pick the other
 * one.
 */
export function resolveUiAssetOriginSetting(params: {
  env: NodeJS.ProcessEnv;
  configValue: string | undefined;
}): UiAssetOriginSetting {
  const envValue = params.env[UI_ASSET_ORIGIN_ENV]?.trim();
  const configValue = params.configValue?.trim();
  const source = envValue ? "env" : configValue ? "config" : null;
  const raw = envValue || configValue;
  if (!source || !raw) {
    return { kind: "unset" };
  }
  const parsed = parseUiAssetOrigin(raw);
  return parsed.ok
    ? { kind: "set", origin: parsed.origin, source }
    : { kind: "invalid", source, reason: parsed.reason };
}

/**
 * Markup the rewrite and the entry lookup must not read as tags: comments,
 * style blocks and the bodies of scripts. The alternatives mirror
 * `INLINE_SCRIPT_SCAN` in control-ui-csp.ts (#846: a `<script>` inside a
 * comment is text). A script's open tag is captured on its own, so its `src`
 * is rewritten and its body never is; any other tag is captured whole.
 */
const MARKUP_SCAN =
  /<!--(?:-?>|[^]*?(?:--!?>|$))|<style(?:\s[^>]*)?>[^]*?(?:<\/style\s*>|$)|(<script(?:\s[^>]*)?>)[^]*?<\/script\s*>|(<[a-zA-Z][^>]*>)/gi;

/** `src="/assets/` or `href='/assets/` inside one tag. */
const ASSET_ATTRIBUTE = /(\s(?:src|href)\s*=\s*)(["'])\/assets\//gi;

function rewriteTag(tag: string, origin: string): string {
  return tag.replace(ASSET_ATTRIBUTE, (_match, lead: string, quote: string) => `${lead}${quote}${origin}/assets/`);
}

/**
 * index.html with each tag's `/assets/` reference pointed at `origin`. Inline
 * script bodies, style blocks and comments are left byte for byte, so the
 * inline-script hashes do not move; the caller hashes the rewritten document
 * anyway, which is what is sent.
 */
export function rewriteIndexHtmlAssetUrls(html: string, origin: string): string {
  const re = new RegExp(MARKUP_SCAN.source, MARKUP_SCAN.flags);
  return html.replace(re, (whole: string, scriptOpen: string | undefined, tag: string | undefined) => {
    if (scriptOpen !== undefined) {
      return rewriteTag(scriptOpen, origin) + whole.slice(scriptOpen.length);
    }
    if (tag !== undefined) {
      return rewriteTag(tag, origin);
    }
    return whole;
  });
}

const MODULE_TYPE = /\stype\s*=\s*["']?module["'\s>]/i;
const ASSET_SRC = /\ssrc\s*=\s*(["'])(\/assets\/[^"'\s]+)\1/i;

/**
 * The build's entry: the first module script whose `src` is under `/assets/`
 * (Vite writes one, `/assets/index-<hash>.js`). Its name changes with every
 * build, so it is what the check asks the origin for.
 */
export function findIndexHtmlEntryScript(html: string): string | null {
  const re = new RegExp(MARKUP_SCAN.source, MARKUP_SCAN.flags);
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    const open = match[1];
    if (open === undefined || !MODULE_TYPE.test(open)) {
      continue;
    }
    const src = ASSET_SRC.exec(open);
    if (src) {
      return src[2];
    }
  }
  return null;
}
