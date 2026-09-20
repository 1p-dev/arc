import { toast } from "sonner";

/**
 * Copy a value, or hand the person a box they can copy from themselves.
 *
 * `navigator.clipboard` is absent over plain HTTP and can be refused by policy,
 * and a Copy button that silently does nothing is worse than no button: the
 * person walks off believing they have the URL. The prompt fallback is the
 * pattern the Webhooks and Phone lines pages already use; this is the same
 * behaviour in one place so a new surface does not have to rediscover it.
 */
export function copyText(text: string, what: string): void {
  const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
  if (clipboard?.writeText) {
    clipboard
      .writeText(text)
      .then(() => toast.success(`${what} copied`))
      .catch(() => window.prompt(`Copy the ${what.toLowerCase()}:`, text));
    return;
  }
  window.prompt(`Copy the ${what.toLowerCase()}:`, text);
}
