import type { BrowserActionOk, BrowserActionPathResult, BrowserActionTabResult } from "./client-actions-types.js";
import { buildProfileQuery, withBaseUrl } from "./client-actions-url.js";
import { fetchBrowserJson } from "./client-fetch.js";
import type { SecretFieldTextContext, SecretFieldVerdict } from "./secret-fields.js";
import {
  DEFAULT_BROWSER_TRANSPORT_TIMEOUT_MS,
  resolveBrowserActionTransportTimeoutMs,
  resolveBrowserTransportTimeoutMs,
} from "./timeouts.js";

export type BrowserFormField = {
  ref: string;
  type: string;
  value?: string | number | boolean;
};

export type BrowserActRequest =
  | {
      kind: "click";
      ref?: string;
      selector?: string;
      targetId?: string;
      doubleClick?: boolean;
      button?: string;
      modifiers?: string[];
      delayMs?: number;
      timeoutMs?: number;
    }
  | {
      kind: "type";
      ref?: string;
      selector?: string;
      text: string;
      targetId?: string;
      submit?: boolean;
      slowly?: boolean;
      timeoutMs?: number;
    }
  | { kind: "press"; key: string; targetId?: string; delayMs?: number }
  | {
      kind: "hover";
      ref?: string;
      selector?: string;
      targetId?: string;
      timeoutMs?: number;
    }
  | {
      kind: "scrollIntoView";
      ref?: string;
      selector?: string;
      targetId?: string;
      timeoutMs?: number;
    }
  | {
      kind: "drag";
      startRef?: string;
      startSelector?: string;
      endRef?: string;
      endSelector?: string;
      targetId?: string;
      timeoutMs?: number;
    }
  | {
      kind: "select";
      ref?: string;
      selector?: string;
      values: string[];
      targetId?: string;
      timeoutMs?: number;
    }
  | {
      kind: "fill";
      fields: BrowserFormField[];
      targetId?: string;
      timeoutMs?: number;
    }
  | { kind: "resize"; width: number; height: number; targetId?: string }
  | {
      kind: "wait";
      timeMs?: number;
      text?: string;
      textGone?: string;
      selector?: string;
      url?: string;
      loadState?: "load" | "domcontentloaded" | "networkidle";
      fn?: string;
      targetId?: string;
      timeoutMs?: number;
    }
  | { kind: "evaluate"; fn: string; ref?: string; targetId?: string; timeoutMs?: number }
  | { kind: "close"; targetId?: string }
  | {
      kind: "batch";
      actions: BrowserActRequest[];
      targetId?: string;
      stopOnError?: boolean;
    };

export type BrowserActResponse = {
  ok: true;
  targetId: string;
  url?: string;
  result?: unknown;
  results?: Array<{ ok: boolean; error?: string }>;
};

export type BrowserDownloadPayload = {
  url: string;
  suggestedFilename: string;
  path: string;
};

type BrowserDownloadResult = { ok: true; targetId: string; download: BrowserDownloadPayload };

async function postDownloadRequest(
  baseUrl: string | undefined,
  route: "/wait/download" | "/download",
  body: Record<string, unknown>,
  profile?: string,
  timeoutMs?: number,
): Promise<BrowserDownloadResult> {
  const q = buildProfileQuery(profile);
  return await fetchBrowserJson<BrowserDownloadResult>(withBaseUrl(baseUrl, `${route}${q}`), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    timeoutMs: resolveBrowserTransportTimeoutMs(timeoutMs ?? 120_000),
  });
}

export async function browserNavigate(
  baseUrl: string | undefined,
  opts: {
    url: string;
    targetId?: string;
    profile?: string;
    timeoutMs?: number;
  },
): Promise<BrowserActionTabResult> {
  const q = buildProfileQuery(opts.profile);
  return await fetchBrowserJson<BrowserActionTabResult>(withBaseUrl(baseUrl, `/navigate${q}`), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      url: opts.url,
      targetId: opts.targetId,
      timeoutMs: opts.timeoutMs,
    }),
    timeoutMs: resolveBrowserTransportTimeoutMs(opts.timeoutMs),
  });
}

export async function browserArmDialog(
  baseUrl: string | undefined,
  opts: {
    accept: boolean;
    promptText?: string;
    targetId?: string;
    timeoutMs?: number;
    profile?: string;
  },
): Promise<BrowserActionOk> {
  const q = buildProfileQuery(opts.profile);
  return await fetchBrowserJson<BrowserActionOk>(withBaseUrl(baseUrl, `/hooks/dialog${q}`), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      accept: opts.accept,
      promptText: opts.promptText,
      targetId: opts.targetId,
      timeoutMs: opts.timeoutMs,
    }),
    timeoutMs: DEFAULT_BROWSER_TRANSPORT_TIMEOUT_MS,
  });
}

export type BrowserSecretFields = {
  ok: true;
  targetId: string;
  /** Per ref: whether it is a secret field, or null when its element could not be asked. */
  isSecret: Record<string, boolean | null>; // secret-scan-ok: a type, not a credential
  /** Optional per-ref boolean verdicts (including value-derived name/description/placeholder flags). */
  details?: Record<string, SecretFieldVerdict>;
};

/** Which of these snapshot refs are password, one-time-code or card fields (secret-fields.ts). */
export async function browserSecretFields(
  baseUrl: string | undefined,
  opts: { refs: string[]; targetId?: string; profile?: string; texts?: Record<string, SecretFieldTextContext> },
): Promise<BrowserSecretFields> {
  const q = buildProfileQuery(opts.profile);
  return await fetchBrowserJson<BrowserSecretFields>(withBaseUrl(baseUrl, `/secret-fields${q}`), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      refs: opts.refs,
      targetId: opts.targetId,
      ...(opts.texts && Object.keys(opts.texts).length > 0 ? { texts: opts.texts } : {}),
    }),
    timeoutMs: DEFAULT_BROWSER_TRANSPORT_TIMEOUT_MS,
  });
}

export type BrowserCover =
  | { ok: true; targetId: string; covered: false }
  | { ok: true; targetId: string; covered: true; dialog: boolean; snapshot: string };

/** Whether something covers the control a snapshot ref names, and the covering element's snapshot (cover.ts). */
export async function browserCover(
  baseUrl: string | undefined,
  opts: { ref: string; targetId?: string; profile?: string },
): Promise<BrowserCover> {
  const q = buildProfileQuery(opts.profile);
  return await fetchBrowserJson<BrowserCover>(withBaseUrl(baseUrl, `/cover${q}`), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ref: opts.ref, targetId: opts.targetId }),
    timeoutMs: DEFAULT_BROWSER_TRANSPORT_TIMEOUT_MS,
  });
}

export type BrowserQuiet = { ok: true; targetId: string; quiet: boolean; waitedMs: number };

/** Waits until the page's DOM is quiet, or the cap (quiet.ts); `quiet` is false when the cap ended it. */
export async function browserQuiet(
  baseUrl: string | undefined,
  opts: { targetId?: string; profile?: string; quietMs?: number; maxMs?: number },
): Promise<BrowserQuiet> {
  const q = buildProfileQuery(opts.profile);
  return await fetchBrowserJson<BrowserQuiet>(withBaseUrl(baseUrl, `/quiet${q}`), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ targetId: opts.targetId, quietMs: opts.quietMs, maxMs: opts.maxMs }),
    timeoutMs: (opts.maxMs ?? 2000) + DEFAULT_BROWSER_TRANSPORT_TIMEOUT_MS,
  });
}

/** `armed` (with a `note`): the files only wait for a chooser a later click opens. */
export type BrowserFileChooserResult = BrowserActionOk & { armed?: boolean; note?: string };

export async function browserArmFileChooser(
  baseUrl: string | undefined,
  opts: {
    paths: string[];
    ref?: string;
    inputRef?: string;
    element?: string;
    /** The iframe (CSS selector) to find `element` in. */
    frame?: string;
    targetId?: string;
    timeoutMs?: number;
    profile?: string;
  },
): Promise<BrowserFileChooserResult> {
  const q = buildProfileQuery(opts.profile);
  return await fetchBrowserJson<BrowserFileChooserResult>(withBaseUrl(baseUrl, `/hooks/file-chooser${q}`), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      paths: opts.paths,
      ref: opts.ref,
      inputRef: opts.inputRef,
      element: opts.element,
      frame: opts.frame,
      targetId: opts.targetId,
      timeoutMs: opts.timeoutMs,
    }),
    // With a ref, the route waits up to timeoutMs for the click to open a chooser.
    timeoutMs: (opts.timeoutMs ?? 0) + DEFAULT_BROWSER_TRANSPORT_TIMEOUT_MS,
  });
}

export async function browserWaitForDownload(
  baseUrl: string | undefined,
  opts: {
    path?: string;
    targetId?: string;
    timeoutMs?: number;
    profile?: string;
  },
): Promise<BrowserDownloadResult> {
  return await postDownloadRequest(
    baseUrl,
    "/wait/download",
    {
      targetId: opts.targetId,
      path: opts.path,
      timeoutMs: opts.timeoutMs,
    },
    opts.profile,
    opts.timeoutMs,
  );
}

export async function browserDownload(
  baseUrl: string | undefined,
  opts: {
    ref: string;
    path: string;
    targetId?: string;
    timeoutMs?: number;
    profile?: string;
  },
): Promise<BrowserDownloadResult> {
  return await postDownloadRequest(
    baseUrl,
    "/download",
    {
      targetId: opts.targetId,
      ref: opts.ref,
      path: opts.path,
      timeoutMs: opts.timeoutMs,
    },
    opts.profile,
    opts.timeoutMs,
  );
}

export async function browserAct(
  baseUrl: string | undefined,
  req: BrowserActRequest,
  opts?: { profile?: string },
): Promise<BrowserActResponse> {
  const q = buildProfileQuery(opts?.profile);
  return await fetchBrowserJson<BrowserActResponse>(withBaseUrl(baseUrl, `/act${q}`), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(req),
    timeoutMs: resolveBrowserActionTransportTimeoutMs(req),
  });
}

export async function browserScreenshotAction(
  baseUrl: string | undefined,
  opts: {
    targetId?: string;
    fullPage?: boolean;
    ref?: string;
    element?: string;
    frame?: string;
    type?: "png" | "jpeg";
    profile?: string;
  },
): Promise<BrowserActionPathResult> {
  const q = buildProfileQuery(opts.profile);
  return await fetchBrowserJson<BrowserActionPathResult>(withBaseUrl(baseUrl, `/screenshot${q}`), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      targetId: opts.targetId,
      fullPage: opts.fullPage,
      ref: opts.ref,
      element: opts.element,
      frame: opts.frame,
      type: opts.type,
    }),
    timeoutMs: DEFAULT_BROWSER_TRANSPORT_TIMEOUT_MS,
  });
}
