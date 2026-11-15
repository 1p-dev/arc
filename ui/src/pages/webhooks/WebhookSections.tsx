import { SearchX } from "lucide-react";
import EmptyState from "@/components/EmptyState";
import { SECTION_LIST_CLASS, SectionCount, SectionHeader } from "@/components/SectionHeader";
import { WEBHOOK_KINDS, webhookKey, webhookMatches, type WebhookEntry, type WebhookKind } from "./webhook-entries";
import { WebhookRow } from "./WebhookRow";

/**
 * The webhooks, one section per kind the instance has, each saying what a post
 * to it does over its rows on one surface. The kind filter shows one section;
 * the header's filter narrows the rows, and each count says how many of how
 * many show. A filter that leaves nothing says so.
 */
export function WebhookSections({
  entries,
  kind,
  query,
  now,
  busyKey,
  onSwitch,
  onRevoke,
}: {
  entries: WebhookEntry[];
  kind: "all" | WebhookKind;
  query: string;
  now: number;
  busyKey: string | null;
  onSwitch: (entry: WebhookEntry, on: boolean) => void;
  onRevoke: (entry: WebhookEntry) => void;
}) {
  const sections = WEBHOOK_KINDS.filter((section) => kind === "all" || section.kind === kind)
    .map((section) => {
      const all = entries.filter((entry) => entry.kind === section.kind);
      return { ...section, all, shown: all.filter((entry) => webhookMatches(entry, query)) };
    })
    .filter((section) => section.shown.length > 0);

  if (sections.length === 0) {
    return (
      <EmptyState
        icon={SearchX}
        title={query ? `No webhooks match “${query}”` : "No webhooks of this kind"}
        description={query ? "Try a name, part of an address, a flow or an owner." : "Choose All to see every webhook."}
      />
    );
  }

  return (
    <div className="space-y-10">
      {sections.map((section) => {
        const headingId = `webhooks-${section.kind}`;
        return (
          <section key={section.kind} aria-labelledby={headingId} data-webhook-kind={section.kind} className="space-y-4">
            <SectionHeader
              headingId={headingId}
              title={section.title}
              testId={`webhooks-${section.kind}-header`}
              count={
                query ? (
                  <SectionCount value={section.shown.length} total={section.all.length} label="shown" />
                ) : (
                  <SectionCount value={section.all.length} label={section.all.length === 1 ? "webhook" : "webhooks"} />
                )
              }
              description={section.description}
            />
            <ul aria-labelledby={headingId} className={SECTION_LIST_CLASS}>
              {section.shown.map((entry) => {
                const key = webhookKey(entry);
                return (
                  <WebhookRow
                    key={key}
                    entry={entry}
                    now={now}
                    busy={busyKey === key}
                    onSwitch={(on) => onSwitch(entry, on)}
                    onRevoke={() => onRevoke(entry)}
                  />
                );
              })}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
