export const NOVNC_CLIPBOARD_BRIDGE_SUFFIX = "/app/easy-clipboard.js";

const NOVNC_CLIPBOARD_BRIDGE_TAG =
  '<script type="module" crossorigin="anonymous" src="app/easy-clipboard.js"></script>';

const NOVNC_CLIPBOARD_BRIDGE_SOURCE_TEMPLATE = String.raw`
import UI from "./ui.js";

const CHANNEL = "easy.browser.clipboard.v1";
const ALLOW_INPUT = __EASY_ALLOW_INPUT__;
const DOWNLOAD_STATUS_URL = new URL("status", window.location.href).toString();
const DOWNLOAD_POLL_MS = 2000;
const handledDownloads = new Set();
let attachedRfb = null;
let pendingPaste = null;
let observerResizeSignature = null;
let downloadPollTimer = null;

function send(action, detail = {}) {
  window.parent.postMessage({ channel: CHANNEL, action, ...detail }, "*");
}

function installObserverPointerCue() {
  if (ALLOW_INPUT) return;
  const style = document.createElement("style");
  style.textContent =
    "#noVNC_screen, #noVNC_canvas, #noVNC_canvas canvas { cursor: not-allowed !important; }";
  document.head.appendChild(style);
  window.addEventListener(
    "pointerdown",
    () => {
      send("control-cue");
    },
    true,
  );
}

function parseDownloads(value) {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (
      !item ||
      typeof item !== "object" ||
      typeof item.name !== "string" ||
      typeof item.modifiedAt !== "string" ||
      typeof item.url !== "string"
    ) {
      return [];
    }
    try {
      const url = new URL(item.url, DOWNLOAD_STATUS_URL);
      if (url.origin !== window.location.origin) return [];
      return [{ name: item.name, modifiedAt: item.modifiedAt, url: url.toString() }];
    } catch {
      return [];
    }
  });
}

function downloadKey(download) {
  return download.url + "\u0000" + download.modifiedAt;
}

function saveDownload(download) {
  const link = document.createElement("a");
  link.href = download.url;
  link.download = download.name;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
}

function updateDownloadTray(downloads) {
  let tray = document.getElementById("easy_browser_downloads");
  if (downloads.length === 0) {
    tray?.remove();
    return;
  }
  if (!tray) {
    tray = document.createElement("details");
    tray.id = "easy_browser_downloads";
    tray.style.cssText =
      "position:fixed;right:12px;bottom:12px;z-index:2147483647;max-width:min(340px,calc(100vw - 24px));" +
      "border:1px solid rgba(255,255,255,.28);border-radius:12px;background:#111827;color:#fff;" +
      "box-shadow:0 12px 30px rgba(0,0,0,.35);font:13px/1.35 system-ui,sans-serif";
    const summary = document.createElement("summary");
    summary.style.cssText =
      "cursor:pointer;list-style:none;padding:9px 12px;font-weight:600;white-space:nowrap";
    tray.appendChild(summary);
    const list = document.createElement("div");
    list.dataset.easyBrowserDownloadList = "true";
    list.style.cssText = "display:grid;gap:3px;padding:0 6px 6px";
    tray.appendChild(list);
    document.body.appendChild(tray);
  }

  const summary = tray.querySelector("summary");
  if (summary) {
    summary.textContent =
      downloads.length === 1 ? "Save downloaded file" : "Save " + downloads.length + " files";
  }
  const list = tray.querySelector("[data-easy-browser-download-list]");
  if (!list) return;
  list.replaceChildren(
    ...downloads.map((download) => {
      const link = document.createElement("a");
      link.href = download.url;
      link.download = download.name;
      link.textContent = download.name;
      link.title = "Save " + download.name + " to this device";
      link.style.cssText =
        "display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;border-radius:8px;" +
        "padding:7px 8px;background:rgba(255,255,255,.09);color:#fff;text-decoration:none";
      return link;
    }),
  );
}

async function pollDownloads() {
  try {
    const response = await fetch(DOWNLOAD_STATUS_URL, {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
    if (response.status === 410) return;
    if (response.ok) {
      const payload = await response.json();
      const downloads = parseDownloads(payload?.downloads);
      updateDownloadTray(downloads);
      for (const download of downloads) {
        const key = downloadKey(download);
        if (handledDownloads.has(key)) continue;
        handledDownloads.add(key);
        saveDownload(download);
      }
    }
  } catch {
    // Keep polling through transient gateway or network failures.
  }
  downloadPollTimer = window.setTimeout(pollDownloads, DOWNLOAD_POLL_MS);
}

function clipboardText() {
  return document.getElementById("noVNC_clipboard_text")?.value ?? "";
}

function updateRemoteClipboard(rfb, text) {
  const clipboard = document.getElementById("noVNC_clipboard_text");
  if (clipboard) clipboard.value = text;
  rfb.clipboardPasteFrom(text);
}

function sendRemoteControlShortcut(rfb, keysym, code) {
  rfb.sendKey(0xffe3, "ControlLeft", true);
  rfb.sendKey(keysym, code, true);
  rfb.sendKey(keysym, code, false);
  rfb.sendKey(0xffe3, "ControlLeft", false);
}

async function copyRemoteTextToSystemClipboard(text) {
  if (!ALLOW_INPUT || !text || typeof navigator.clipboard?.writeText !== "function") return;
  try {
    await navigator.clipboard.writeText(text);
    send("copied");
  } catch {
    // The wide-preview Copy button remains available when browser permissions
    // block automatic clipboard writes.
  }
}

function resizeObserverSession(rfb) {
  if (
    ALLOW_INPUT ||
    !UI.connected ||
    !rfb.resizeSession ||
    rfb._supportsSetDesktopSize !== true ||
    typeof rfb._screenSize !== "function" ||
    typeof rfb._requestRemoteResize !== "function"
  ) {
    return;
  }

  const size = rfb._screenSize();
  const signature = Math.floor(size.w) + "x" + Math.floor(size.h);
  if (observerResizeSignature === signature) return;

  const wasViewOnly = rfb.viewOnly;
  try {
    // noVNC suppresses SetDesktopSize while viewOnly is true. JavaScript runs
    // this block atomically, so input remains unavailable to the operator while
    // the single resize message is sent.
    rfb.viewOnly = false;
    rfb._requestRemoteResize();
    observerResizeSignature = signature;
  } finally {
    rfb.viewOnly = wasViewOnly;
  }
}

function attachClipboard() {
  const rfb = UI.rfb;
  if (!rfb) return;
  if (!ALLOW_INPUT) rfb.viewOnly = true;
  resizeObserverSession(rfb);

  if (rfb !== attachedRfb) {
    attachedRfb = rfb;
    rfb.addEventListener("clipboard", (event) => {
      send("remote-text", { text: event.detail.text });
      void copyRemoteTextToSystemClipboard(event.detail.text);
    });
    send("remote-text", { text: clipboardText() });
  }

  if (UI.connected && pendingPaste !== null) {
    const text = pendingPaste;
    pendingPaste = null;
    updateRemoteClipboard(rfb, text);
    send("pasted");
  }
}

window.addEventListener(
  "keydown",
  (event) => {
    if (
      !ALLOW_INPUT ||
      event.repeat ||
      event.code !== "KeyV" ||
      (!event.ctrlKey && !event.metaKey) ||
      !UI.connected ||
      !UI.rfb ||
      UI.rfb.viewOnly
    ) {
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    void (async () => {
      try {
        if (typeof navigator.clipboard?.readText !== "function") {
          throw new Error("Clipboard read is unavailable");
        }
        const text = await navigator.clipboard.readText();
        updateRemoteClipboard(UI.rfb, text);
        sendRemoteControlShortcut(UI.rfb, 0x0076, "KeyV");
        send("pasted");
      } catch {
        send("paste-unavailable");
      }
    })();
  },
  true,
);

window.addEventListener("message", (event) => {
  if (event.source !== window.parent) return;
  const message = event.data;
  if (!message || message.channel !== CHANNEL) return;

  if (message.action === "sync") {
    attachClipboard();
    send("remote-text", { text: clipboardText() });
    send("ready", { connected: Boolean(UI.connected) });
    return;
  }

  if (message.action === "paste" && typeof message.text === "string") {
    if (!ALLOW_INPUT) return;
    pendingPaste = message.text;
    attachClipboard();
  }
});

const attachTimer = window.setInterval(attachClipboard, 200);
window.addEventListener(
  "pagehide",
  () => {
    window.clearInterval(attachTimer);
    if (downloadPollTimer !== null) window.clearTimeout(downloadPollTimer);
  },
  { once: true },
);
attachClipboard();
installObserverPointerCue();
void pollDownloads();
`;

export function renderNoVncClipboardBridge(allowInput: boolean): string {
  return NOVNC_CLIPBOARD_BRIDGE_SOURCE_TEMPLATE.replace(
    "__EASY_ALLOW_INPUT__",
    allowInput ? "true" : "false",
  );
}

export function injectNoVncClipboardBridge(html: string): string {
  if (html.includes(NOVNC_CLIPBOARD_BRIDGE_SUFFIX.slice(1))) {
    return html;
  }
  if (html.includes("</head>")) {
    return html.replace("</head>", `  ${NOVNC_CLIPBOARD_BRIDGE_TAG}\n</head>`);
  }
  return `${html}\n${NOVNC_CLIPBOARD_BRIDGE_TAG}\n`;
}
