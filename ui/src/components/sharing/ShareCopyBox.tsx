import { ShareLink } from "@/components/connections/ShareLink";

/**
 * The link an approved share `create` made, once, under its card (D7); the
 * caller reads it with `shareLinkFromEntryCopy`, and nothing else draws a
 * share copy box (finding 28).
 */
export function ShareCopyBox({ link }: { link: string }) {
  return (
    <div data-share-copy-box className="mt-1 space-y-1">
      <ShareLink url={link} label="Link" />
      <p className="text-[11px] text-muted-foreground">
        Send this to the person. Pasted into their Player One it asks to join, and you approve each request.
      </p>
    </div>
  );
}
