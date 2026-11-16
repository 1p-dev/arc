import { toast } from "sonner";

/**
 * Put text on the clipboard, or hand the person a box they can copy from
 * themselves. Resolves true when the clipboard took it, so a caller that shows
 * its own confirmation says "Copied" only when it was.
 *
 * `navigator.clipboard` is absent over plain HTTP and can be refused by policy,
 * and a Copy button that silently does nothing is worse than no button: the
 * person walks off believing they have the URL. The prompt fallback is the
 * pattern the Webhooks and Phone lines pages already use; this is the same
 * behaviour in one place so a new surface does not have to rediscover it.
 */
export async function copyTextQuietly(text: string, what: string): Promise<boolean> {
  const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
  if (clipboard?.writeText) {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // Refused: fall through to the box.
    }
  }
  window.prompt(`Copy the ${what.toLowerCase()}:`, text);
  return false;
}

/** The toast a copy says ("Link copied"), for a caller that copied by other means. */
export function sayCopied(what: string): void {
  toast.success(`${what} copied`);
}

/** Copy a value and say so in a toast ("Link copied"), or hand the person a box to copy from. */
export function copyText(text: string, what: string): void {
  void copyTextQuietly(text, what).then((copied) => {
    if (copied) sayCopied(what);
  });
}
