import { useRef } from "react";
import { Activity, ExternalLink } from "lucide-react";
import { MODEL_ROW_HOVER_FILL } from "@/components/model-row-surface";
import { cn } from "@/lib/utils";
import { DETAIL_CARD, DetailSection } from "./DetailSection";
import { arrangeLinks, useLinkGridLayout } from "./link-grid";

type PageLink = { key: string; label: string; href: string };

/** A link reaches 44px on a touch screen without growing on a desktop. */
const LINK_TOUCH = "[@media(pointer:coarse)]:min-h-11";

/**
 * The provider's pages in equal columns, so each link starts on the line of
 * the one above it: two where the card has room for two 8rem columns and the
 * 1rem gap between them (the modal's facts column, most phones), one where it
 * has not. The `max()` holds the count at two on a wider card, the way the
 * cards' tile grid holds its own count (ui-cards `Grid`). A link too wide
 * for a column, and an odd one left over, spans both as a row of its own
 * under the even rows (`link-grid.ts`), so no label wraps in a column.
 */
const LINK_GRID = "grid grid-cols-[repeat(auto-fill,minmax(max(8rem,calc((100%_-_1rem)/2)),1fr))] gap-x-4 gap-y-1 px-4 py-2.5";

/**
 * What the provider says about itself, closing the modal's facts column: its
 * terms note from the catalogue, its own pages (models, pricing, keys, terms)
 * and, as the card's last row under them, its service status page. Nothing
 * renders when the catalogue has none of them.
 */
export function ProviderAbout({
  providerName,
  termsNote,
  statusUrl,
  links,
}: {
  providerName: string;
  termsNote?: string;
  statusUrl?: string;
  links: PageLink[];
}) {
  const gridRef = useRef<HTMLDivElement>(null);
  const layout = useLinkGridLayout(gridRef, links.map((link) => `${link.key}:${link.label}`).join("|"));
  if (!termsNote && !statusUrl && links.length === 0) return null;
  const statusHost = statusUrl?.replace(/^https?:\/\//, "").replace(/\/$/, "");
  return (
    <DetailSection title={`About ${providerName}`} description={`What ${providerName} publishes about itself.`}>
      <div className={DETAIL_CARD}>
        {termsNote ? (
          <p className="px-4 py-3 text-sm leading-relaxed text-muted-foreground" data-provider-terms>
            <span className="font-medium text-foreground">Terms: </span>
            {termsNote}
          </p>
        ) : null}
        {links.length > 0 ? (
          <div ref={gridRef} data-provider-links className={LINK_GRID}>
            {arrangeLinks(links, layout).map(({ link, span }) => (
              <a
                key={link.key}
                href={link.href}
                target="_blank"
                rel="noopener noreferrer"
                data-link-key={link.key}
                data-link-span={span ? "" : undefined}
                className={cn(
                  "inline-flex items-center justify-self-start rounded py-0.5 text-sm text-muted-foreground transition-colors hover:text-foreground",
                  LINK_TOUCH,
                  span && "col-span-full",
                  // One line while it fits a column, so its width is its label's; a wide link wraps only past the card's width.
                  !layout.wide.has(link.key) && "whitespace-nowrap",
                )}
              >
                <LinkLabel label={link.label} />
              </a>
            ))}
          </div>
        ) : null}
        {statusUrl ? (
          <a
            href={statusUrl}
            target="_blank"
            rel="noreferrer noopener"
            data-provider-status
            className={cn(
              "flex items-center justify-between gap-3 px-4 py-2 text-sm transition-colors first:rounded-t-xl last:rounded-b-xl",
              MODEL_ROW_HOVER_FILL,
              LINK_TOUCH,
            )}
          >
            <span className="flex items-center gap-2 text-foreground">
              <Activity aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
              Service status
            </span>
            <span className="flex min-w-0 items-center gap-1 text-muted-foreground">
              <span className="truncate">{statusHost}</span>
              <ExternalLink aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
            </span>
          </a>
        ) : null}
      </div>
    </DetailSection>
  );
}

/**
 * A link's words, with the external-link icon bound to the last word so it
 * never starts a line alone when a label is wider than the card itself.
 */
function LinkLabel({ label }: { label: string }) {
  const cut = label.lastIndexOf(" ") + 1;
  return (
    <span>
      {label.slice(0, cut)}
      <span className="whitespace-nowrap" data-link-last-word>
        {label.slice(cut)}
        <ExternalLink aria-hidden="true" className="ml-1 inline-block h-3.5 w-3.5 align-[-0.2em]" />
      </span>
    </span>
  );
}
