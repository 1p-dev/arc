export const NOVNC_CLIPBOARD_BRIDGE_SUFFIX = "/app/player-one-clipboard.js";

const NOVNC_CLIPBOARD_BRIDGE_TAG =
  '<script type="module" crossorigin="anonymous" src="app/player-one-clipboard.js"></script>';

const NOVNC_CLIPBOARD_BRIDGE_SOURCE_TEMPLATE = String.raw`
import UI from "./ui.js";

const CHANNEL = "player-one.browser.clipboard.v1";
let allowInput = __PLAYER_ONE_ALLOW_INPUT__;
const DOWNLOAD_STATUS_URL = new URL("status", window.location.href).toString();
const DOWNLOAD_POLL_MS = 2000;
const REMOTE_CLIPBOARD_SETTLE_MS = 75;
const REMOTE_COPY_FALLBACK_MS = 300;
const handledDownloads = new Set();
let attachedRfb = null;
let pendingPaste = null;
let observerResizeSignature = null;
let downloadPollTimer = null;
let localCopyRequested = false;
let localCopyTimer = null;

function send(action, detail = {}) {
  window.parent.postMessage({ channel: CHANNEL, action, ...detail }, "*");
}

function installObserverPointerCue() {
  const style = document.createElement("style");
  style.textContent =
    'html[data-player-one-browser-view-only="true"] #noVNC_screen,' +
    'html[data-player-one-browser-view-only="true"] #noVNC_canvas,' +
    'html[data-player-one-browser-view-only="true"] #noVNC_canvas canvas {' +
    "cursor: not-allowed !important; }";
  document.head.appendChild(style);
  window.addEventListener(
    "pointerdown",
    () => {
      if (!allowInput) send("control-cue");
    },
    true,
  );
}

function applyInputMode(nextAllowInput) {
  if (allowInput === nextAllowInput) {
    if (UI.rfb && UI.rfb.viewOnly !== !nextAllowInput) {
      UI.rfb.viewOnly = !nextAllowInput;
    }
    return;
  }
  allowInput = nextAllowInput;
  document.documentElement.dataset.playerOneBrowserViewOnly = nextAllowInput ? "false" : "true";
  if (UI.rfb && UI.rfb.viewOnly !== !nextAllowInput) {
    UI.rfb.viewOnly = !nextAllowInput;
  }
  if (!nextAllowInput) {
    pendingPaste = null;
    clearLocalCopyRequest();
  }
}

function applyStatusControlState(payload) {
  if (typeof payload?.viewOnly === "boolean") {
    applyInputMode(!payload.viewOnly);
  }
}

async function refreshControlState() {
  try {
    const response = await fetch(DOWNLOAD_STATUS_URL, {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
    if (response.status === 410) {
      applyInputMode(false);
      return;
    }
    if (!response.ok) return;
    applyStatusControlState(await response.json());
  } catch {
    // The regular status poll will retry transient failures.
  }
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
  let tray = document.getElementById("player_one_browser_downloads");
  if (downloads.length === 0) {
    tray?.remove();
    return;
  }
  if (!tray) {
    tray = document.createElement("details");
    tray.id = "player_one_browser_downloads";
    tray.style.cssText =
      "position:fixed;right:12px;bottom:12px;z-index:2147483647;max-width:min(340px,calc(100vw - 24px));" +
      "border:1px solid rgba(255,255,255,.28);border-radius:12px;background:#111827;color:#fff;" +
      "box-shadow:0 12px 30px rgba(0,0,0,.35);font:13px/1.35 system-ui,sans-serif";
    const summary = document.createElement("summary");
    summary.style.cssText =
      "cursor:pointer;list-style:none;padding:9px 12px;font-weight:600;white-space:nowrap";
    tray.appendChild(summary);
    const list = document.createElement("div");
    list.dataset.playerOneBrowserDownloadList = "true";
    list.style.cssText = "display:grid;gap:3px;padding:0 6px 6px";
    tray.appendChild(list);
    document.body.appendChild(tray);
  }

  const summary = tray.querySelector("summary");
  if (summary) {
    summary.textContent =
      downloads.length === 1 ? "Save downloaded file" : "Save " + downloads.length + " files";
  }
  const list = tray.querySelector("[data-player-one-browser-download-list]");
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
    if (response.status === 410) {
      applyInputMode(false);
      return;
    }
    if (response.ok) {
      const payload = await response.json();
      applyStatusControlState(payload);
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
    // Keep polling through transient runtime or network failures.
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

// Copying OUT is allowed while watching, but noVNC drops sendKey whenever
// viewOnly is set. JavaScript runs this block atomically, so the operator never
// gains input: the flag is restored before any event can be handled.
function sendRemoteCopyShortcut(rfb) {
  const wasViewOnly = rfb.viewOnly;
  try {
    rfb.viewOnly = false;
    sendRemoteControlShortcut(rfb, 0x0063, "KeyC");
  } finally {
    rfb.viewOnly = wasViewOnly;
  }
}

async function pasteIntoRemoteBrowser(rfb, text) {
  updateRemoteClipboard(rfb, text);
  await new Promise((resolve) => window.setTimeout(resolve, REMOTE_CLIPBOARD_SETTLE_MS));
  if (!UI.connected || UI.rfb !== rfb || rfb.viewOnly) {
    throw new Error("The remote browser is not ready for input");
  }
  sendRemoteControlShortcut(rfb, 0x0076, "KeyV");
}

async function copyRemoteTextToSystemClipboard(text) {
  if (!text) return;
  if (typeof navigator.clipboard?.writeText !== "function") {
    send("clipboard-blocked", { intent: "copy" });
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    send("copied");
  } catch {
    // Say the write was refused. Swallowing it leaves the operator holding a
    // stale clipboard and pasting the wrong value into a credential field.
    send("clipboard-blocked", { intent: "copy" });
  }
}

function clearLocalCopyRequest() {
  localCopyRequested = false;
  if (localCopyTimer !== null) {
    window.clearTimeout(localCopyTimer);
    localCopyTimer = null;
  }
}

function copyRequestedRemoteText(text) {
  if (!localCopyRequested) return;
  clearLocalCopyRequest();
  void copyRemoteTextToSystemClipboard(text);
}

function expectRemoteCopy() {
  clearLocalCopyRequest();
  localCopyRequested = true;
  localCopyTimer = window.setTimeout(() => {
    localCopyTimer = null;
    if (!localCopyRequested) return;
    localCopyRequested = false;
    void copyRemoteTextToSystemClipboard(clipboardText());
  }, REMOTE_COPY_FALLBACK_MS);
}

function resizeObserverSession(rfb) {
  if (
    allowInput ||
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
  if (rfb.viewOnly !== !allowInput) {
    rfb.viewOnly = !allowInput;
  }
  resizeObserverSession(rfb);

  if (rfb !== attachedRfb) {
    attachedRfb = rfb;
    rfb.addEventListener("clipboard", (event) => {
      send("remote-text", { text: event.detail.text });
      copyRequestedRemoteText(event.detail.text);
    });
    send("remote-text", { text: clipboardText() });
  }

  if (allowInput && UI.connected && pendingPaste !== null) {
    const text = pendingPaste;
    pendingPaste = null;
    void pasteIntoRemoteBrowser(rfb, text).then(
      () => send("pasted"),
      () => send("paste-unavailable"),
    );
  }
}

window.addEventListener(
  "keydown",
  (event) => {
    if (
      event.repeat ||
      (!event.ctrlKey && !event.metaKey) ||
      !UI.connected ||
      !UI.rfb ||
      (event.code !== "KeyC" && event.code !== "KeyV")
    ) {
      return;
    }
    const rfb = UI.rfb;
    if (event.code === "KeyC") {
      event.preventDefault();
      event.stopImmediatePropagation();
      expectRemoteCopy();
      sendRemoteCopyShortcut(rfb);
      return;
    }
    if (!allowInput || rfb.viewOnly) {
      // Pasting INTO the remote browser is input, so it stays with whoever holds
      // control -- but say so rather than swallowing the shortcut, which reads as
      // a dead paste and sends people back to typing secrets by hand (#640).
      send("clipboard-needs-control", { intent: "paste" });
      return;
    }
    if (event.code !== "KeyV") return;
    event.preventDefault();
    event.stopImmediatePropagation();
    void (async () => {
      try {
        if (typeof navigator.clipboard?.readText !== "function") {
          throw new Error("Clipboard read is unavailable");
        }
        const text = await navigator.clipboard.readText();
        await pasteIntoRemoteBrowser(rfb, text);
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

  if (message.action === "copy") {
    // The wide preview asks for this when the person presses Ctrl+C while
    // watching: the shield keeps focus out of this frame, so the parent runs
    // the local write and we only fetch what the remote holds.
    const rfb = UI.rfb;
    if (!rfb || !UI.connected) {
      send("copy-result", { text: "" });
      return;
    }
    clearLocalCopyRequest();
    sendRemoteCopyShortcut(rfb);
    window.setTimeout(
      () => send("copy-result", { text: clipboardText() }),
      REMOTE_COPY_FALLBACK_MS,
    );
    return;
  }

  if (message.action === "view-only") {
    applyInputMode(false);
    return;
  }

  if (message.action === "refresh-control") {
    void refreshControlState();
    return;
  }

  if (message.action === "paste" && typeof message.text === "string") {
    if (!allowInput) return;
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
    clearLocalCopyRequest();
  },
  { once: true },
);
document.documentElement.dataset.playerOneBrowserViewOnly = allowInput ? "false" : "true";
attachClipboard();
installObserverPointerCue();
void pollDownloads();
`;

export function renderNoVncClipboardBridge(allowInput: boolean): string {
  return NOVNC_CLIPBOARD_BRIDGE_SOURCE_TEMPLATE.replace("__PLAYER_ONE_ALLOW_INPUT__", allowInput ? "true" : "false");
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
