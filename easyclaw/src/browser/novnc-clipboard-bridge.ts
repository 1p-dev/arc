export const NOVNC_CLIPBOARD_BRIDGE_SUFFIX = "/app/easy-clipboard.js";

const NOVNC_CLIPBOARD_BRIDGE_TAG =
  '<script type="module" crossorigin="anonymous" src="app/easy-clipboard.js"></script>';

const NOVNC_CLIPBOARD_BRIDGE_SOURCE_TEMPLATE = String.raw`
import UI from "./ui.js";

const CHANNEL = "easy.browser.clipboard.v1";
const ALLOW_INPUT = __EASY_ALLOW_INPUT__;
let attachedRfb = null;
let pendingPaste = null;

function send(action, detail = {}) {
  window.parent.postMessage({ channel: CHANNEL, action, ...detail }, "*");
}

function clipboardText() {
  return document.getElementById("noVNC_clipboard_text")?.value ?? "";
}

function attachClipboard() {
  const rfb = UI.rfb;
  if (!rfb) return;
  if (!ALLOW_INPUT) rfb.viewOnly = true;

  if (rfb !== attachedRfb) {
    attachedRfb = rfb;
    rfb.addEventListener("clipboard", (event) => {
      send("remote-text", { text: event.detail.text });
    });
    send("remote-text", { text: clipboardText() });
  }

  if (UI.connected && pendingPaste !== null) {
    const text = pendingPaste;
    pendingPaste = null;
    rfb.clipboardPasteFrom(text);
    send("pasted");
  }
}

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
    const clipboard = document.getElementById("noVNC_clipboard_text");
    if (clipboard) clipboard.value = message.text;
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
