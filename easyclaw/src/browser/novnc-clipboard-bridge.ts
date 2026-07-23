export const NOVNC_CLIPBOARD_BRIDGE_SUFFIX = "/app/easy-clipboard.js";

const NOVNC_CLIPBOARD_BRIDGE_TAG =
  '<script type="module" crossorigin="anonymous" src="app/easy-clipboard.js"></script>';

const NOVNC_CLIPBOARD_BRIDGE_SOURCE_TEMPLATE = String.raw`
import UI from "./ui.js";

const CHANNEL = "easy.browser.clipboard.v1";
const ALLOW_INPUT = __EASY_ALLOW_INPUT__;
let attachedRfb = null;
let pendingPaste = null;
let observerResizeSignature = null;

function send(action, detail = {}) {
  window.parent.postMessage({ channel: CHANNEL, action, ...detail }, "*");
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
window.addEventListener("pagehide", () => window.clearInterval(attachTimer), { once: true });
attachClipboard();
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
