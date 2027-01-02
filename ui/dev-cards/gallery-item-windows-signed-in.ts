/**
 * The first import of gallery-item-windows.tsx: this browser is signed in, as an item's window asks before it takes its
 * hold (item-window-hold.ts), and nothing goes to a server. The app's own client starts to connect as its module loads
 * (gateway/store.ts); its socket never opens here, and the page reads from the gallery's stand-in instead.
 */
import { defaultConfig, isConfigured, saveConfig } from "../src/gateway/settings";

const GATEWAY = "ws://gateway.item-windows.test/ws";
const BrowserSocket = window.WebSocket;

class QuietSocket extends EventTarget {
  readonly readyState = BrowserSocket.CONNECTING;
  readonly bufferedAmount = 0;
  send(): void {}
  close(): void {}
}

window.WebSocket = new Proxy(BrowserSocket, {
  construct: (Socket, args: [string | URL, (string | string[])?]) =>
    String(args[0]).startsWith(GATEWAY) ? (new QuietSocket() as unknown as WebSocket) : new Socket(...args),
});

if (!isConfigured()) {
  saveConfig({ ...defaultConfig, url: GATEWAY, sidecarUrl: window.location.origin, bootstrapToken: "gallery" }); // secret-scan-ok: a gallery's stand-in value
}
