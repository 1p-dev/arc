import { Activity, ExternalLink } from "lucide-react";
import { MODEL_ROW_HOVER_FILL } from "@/components/model-row-surface";
import { cn } from "@/lib/utils";
import { DETAIL_CARD, DetailSection } from "./DetailSection";

type PageLink = { key: string; label: string; href: string };

/** A link reaches 44px on a touch screen without growing on a desktop. */
const LINK_TOUCH = "[@media(pointer:coarse)]:min-h-11";

/**
 * What the provider says about itself, closing the modal's facts column: its
 * terms note from the catalogue, its service status page and its own pages
 * (models, pricing, keys, terms). Nothing renders when the catalogue has none
 * of them.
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
        {statusUrl ? (
          <a
            href={statusUrl}
            target="_blank"
            rel="noreferrer noopener"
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
        {links.length > 0 ? (
          <div data-provider-links className="flex flex-wrap gap-x-4 gap-y-1 px-4 py-2.5">
            {links.map((link) => (
              <a
                key={link.key}
                href={link.href}
                target="_blank"
                rel="noopener noreferrer"
                className={cn(
                  "inline-flex items-center gap-1 rounded py-0.5 text-sm text-muted-foreground transition-colors hover:text-foreground",
                  LINK_TOUCH,
                )}
              >
                {link.label}
                <ExternalLink aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
              </a>
            ))}
          </div>
        ) : null}
      </div>
    </DetailSection>
  );
}
