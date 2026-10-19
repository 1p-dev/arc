/**
 * Print a print document (print-document.ts) with the browser's own print
 * dialog, which also offers Save as PDF.
 *
 * The document goes into a hidden frame sandboxed with `allow-same-origin` and
 * `allow-modals` and nothing else: no script runs inside it (an HTML file's
 * own scripts stay inert, as they do in the runtime's PDF render), so sharing
 * the app's origin gives the document no reach into the app, and a content
 * policy keeps it from loading anything but its own assets
 * (`printContentPolicy`). The same origin is what lets this page wait for the
 * frame's fonts and call its `print()`, which `allow-modals` permits. The
 * frame goes once the dialog has closed.
 */
import { withPrintContentPolicy } from "@/lib/print-document";

/** How long a frame whose browser never says the dialog closed is kept, so a slow dialog is not printed blank. */
const FALLBACK_REMOVAL_MS = 10 * 60_000;

let current: HTMLIFrameElement | null = null;

function removeFrame(frame: HTMLIFrameElement): void {
  frame.remove();
  if (current === frame) current = null;
}

/**
 * Print `html`. `assetOrigins` are the origins its own assets come from (the
 * runtime's, for the signed workspace links); nothing else is loaded.
 */
export function printDocument(html: string, title: string, assetOrigins: readonly string[] = []): Promise<void> {
  // One print at a time: a frame left over from the last one goes.
  if (current) removeFrame(current);
  const frame = document.createElement("iframe");
  current = frame;
  frame.setAttribute("sandbox", "allow-same-origin allow-modals");
  frame.setAttribute("aria-hidden", "true");
  frame.setAttribute("data-print-frame", "");
  frame.title = title;
  frame.tabIndex = -1;
  // Off-screen with a real size: a frame with no box lays its document out at nothing in some browsers.
  frame.style.cssText = "position:fixed;left:-10000px;top:0;width:800px;height:600px;border:0;opacity:0;pointer-events:none;";
  frame.srcdoc = withPrintContentPolicy(html, assetOrigins);
  return new Promise<void>((resolve, reject) => {
    frame.addEventListener(
      "load",
      () => {
        const win = frame.contentWindow;
        if (!win) {
          removeFrame(frame);
          reject(new Error("The print view could not be opened."));
          return;
        }
        const fontsReady = win.document.fonts?.ready ?? Promise.resolve();
        void fontsReady
          .catch(() => undefined)
          .then(() => {
            win.addEventListener("afterprint", () => window.setTimeout(() => removeFrame(frame), 0), { once: true });
            window.setTimeout(() => removeFrame(frame), FALLBACK_REMOVAL_MS);
            win.focus();
            win.print();
            resolve();
          })
          .catch((error: unknown) => {
            removeFrame(frame);
            reject(error instanceof Error ? error : new Error(String(error)));
          });
      },
      { once: true },
    );
    document.body.appendChild(frame);
  });
}
