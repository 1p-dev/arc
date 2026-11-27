import { useId, type ReactNode } from "react";
import { ExternalLink } from "lucide-react";
import { ProviderCapabilities } from "@/components/ProviderCapabilities";
import { BillingChip } from "@/components/routing-list/BillingChip";
import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { BILLING_MEANINGS, type BillingPhrase } from "@/lib/billingPhrase";
import { safeExternalUrl, type ProviderPageLinks } from "@/lib/provider-links";
import { capabilitiesOf } from "@/lib/provider-groups";
import type { RoutingKind } from "@/lib/provider-kinds";
import type { ProviderAccountNotes } from "@/lib/providerConnectCards";
import type { ProviderKnownFacts } from "@/components/setup/provider-defs";

/**
 * Beside the connect form: how a new account of the provider bills and what its
 * terms say, with its own pages one click away, and last what it can do, in the
 * card's capability chips (`ProviderCapabilities`). One surface card of rows
 * (ui-surfaces), the account window's language. The last step then lists the
 * uses one by one: this is what it can do, and the next step says what it will
 * do.
 */
export function ConnectAside({
  name,
  serves,
  phrase,
  notes,
  links,
  docsUrl,
  known,
  phraseMeaning,
}: {
  name: string;
  serves: readonly RoutingKind[];
  phrase?: BillingPhrase;
  notes?: ProviderAccountNotes;
  links?: ProviderPageLinks;
  /** The card's own documentation page, where the catalogue links none. */
  docsUrl?: string;
  /** What the provider has said about this way of connecting (Google Antigravity), as plain lines with their sources. */
  known?: ProviderKnownFacts;
  /** The phrase's meaning in the card's own words (Google Antigravity); else the shared one. */
  phraseMeaning?: string;
}) {
  const headingId = useId();
  const pages = [
    { label: "Pricing", url: safeExternalUrl(links?.pricing) },
    { label: "API reference", url: safeExternalUrl(links?.docs) ?? safeExternalUrl(docsUrl) },
    { label: "Service status", url: safeExternalUrl(links?.status) },
  ].filter((page): page is { label: string; url: string } => Boolean(page.url));
  const rows = [
    phrase || notes?.billingNote ? (
      <Row key="bills" title="How it bills">
        {phrase ? (
          <span className="flex flex-wrap items-center gap-1.5">
            <BillingChip phrase={phrase} />
          </span>
        ) : null}
        {phrase ? <span className="block" data-billing-meaning>{phraseMeaning ?? BILLING_MEANINGS[phrase]}</span> : null}
        {phrase === "pay_per_use" ? (
          <span className="block">Agents use a lot of tokens: a subscription usually costs far less for the same models.</span>
        ) : null}
        {notes?.billingNote ? <span className="block">{notes.billingNote}</span> : null}
      </Row>
    ) : null,
    known && known.lines.length > 0 ? (
      <Row key="known" title={known.title}>
        <ul className="space-y-1.5" data-connect-known>
          {known.lines.map((line) => {
            const url = safeExternalUrl(line.source?.url);
            return (
              <li key={line.text} className="block">
                {line.text}
                {line.source && url ? (
                  <>
                    {" "}
                    <a
                      href={url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-foreground underline-offset-2 hover:underline"
                    >
                      {line.source.label}
                      <ExternalLink aria-hidden="true" className="h-3 w-3 text-muted-foreground" />
                    </a>
                  </>
                ) : null}
              </li>
            );
          })}
        </ul>
      </Row>
    ) : null,
    notes?.termsNote ? (
      <Row key="terms" title="Its terms">
        <span className="block">{notes.termsNote}</span>
      </Row>
    ) : null,
    pages.length > 0 ? (
      <Row key="pages" title={`${name}'s pages`}>
        <span className="flex flex-col items-start gap-1">
          {pages.map((page) => (
            <a
              key={page.label}
              href={page.url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex min-h-6 items-center gap-1 text-sm text-foreground underline-offset-2 hover:underline [@media(pointer:coarse)]:min-h-11"
            >
              <span className="sr-only">{name} </span>
              {page.label}
              <ExternalLink aria-hidden="true" className="h-3.5 w-3.5 text-muted-foreground" />
            </a>
          ))}
        </span>
      </Row>
    ) : null,
    // What it can do comes last, under everything else, as on the card.
    capabilitiesOf(serves).length > 0 ? (
      <Row key="can-do" title="What it can do">
        <ProviderCapabilities serves={serves} />
        <span className="block">You choose what it is used for once it is connected.</span>
      </Row>
    ) : null,
  ].filter(Boolean);
  if (rows.length === 0) return null;
  return (
    <section aria-labelledby={headingId} className="space-y-3" data-connect-aside>
      <h3 id={headingId} className="text-sm font-semibold text-foreground">
        About {name}
      </h3>
      <div className={SECTION_LIST_CLASS}>{rows}</div>
    </section>
  );
}

function Row({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-1.5 px-4 py-3 text-xs leading-relaxed text-muted-foreground">
      <p className="text-xs font-medium text-foreground">{title}</p>
      {children}
    </div>
  );
}
