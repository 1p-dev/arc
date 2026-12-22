/**
 * Section 3 of the Account Detail modal: "Trains on your data", showing the
 * vendor's training policy for this account kind, the checked date, a link to
 * the vendor's data page for non-training accounts, and a "How to turn it off"
 * popup with the vendor's exact steps from the catalogue.
 *
 * Provider-free: every fact arrives from the catalogue via `onboard.status`.
 */

import { useState } from "react";
import { ExternalLink } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  displayLinkHost,
  formatCheckedAt,
  trainingSummaryLabel,
  type AccountTrainingInfo,
} from "@/lib/accountUse";
import { cn } from "@/lib/utils";
import { DETAIL_CARD, DetailSection } from "./DetailSection";

export function AccountTrainingSection({
  vendorName,
  training,
  fallbackDataPageUrl,
}: {
  vendorName: string;
  training?: AccountTrainingInfo;
  fallbackDataPageUrl?: string;
}) {
  const [popupOpen, setPopupOpen] = useState(false);

  const summary = trainingSummaryLabel(training, vendorName);
  const isUnknown = !training || training.trains === "unknown";
  const note =
    training?.note ??
    (isUnknown ? "This provider hasn't published whether it trains on your data." : undefined);
  const checkedLabel = formatCheckedAt(training?.checkedAt);
  const linkUrl = training?.link ?? fallbackDataPageUrl;
  const linkText = training?.linkLabel ?? (linkUrl ? displayLinkHost(linkUrl) : undefined);
  const hasTurnOffHelp =
    training !== undefined &&
    (training.trains === "yes" || training.trains === "if_on") &&
    Boolean((training.steps && training.steps.length > 0) || training.setting || linkUrl);

  return (
    <>
      <DetailSection title="Trains on your data" description={null}>
        <div className={cn(DETAIL_CARD, "space-y-1.5 px-4 py-3 text-xs")} data-account-training>
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <span className="text-sm font-medium text-foreground" data-account-training-value>
              {summary}
            </span>
            {checkedLabel ? (
              <span className="text-muted-foreground" data-account-training-checked>
                Checked {checkedLabel}
              </span>
            ) : null}
          </div>

          {note ? (
            <p className="text-muted-foreground" data-account-training-note>
              {note}
            </p>
          ) : null}

          {hasTurnOffHelp || linkUrl ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              {hasTurnOffHelp ? (
                <button
                  type="button"
                  onClick={() => setPopupOpen(true)}
                  data-training-how-to-btn
                  className="font-medium text-foreground underline underline-offset-2 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  How to turn it off
                </button>
              ) : linkUrl ? (
                <a
                  href={linkUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-training-data-page
                  className="inline-flex items-center gap-1 text-muted-foreground underline underline-offset-2 hover:text-foreground"
                >
                  {linkText}
                  <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
                </a>
              ) : null}
            </div>
          ) : null}
        </div>
      </DetailSection>

      {hasTurnOffHelp ? (
        <Dialog open={popupOpen} onOpenChange={setPopupOpen}>
          <DialogContent className="max-w-md" data-training-popup>
            <DialogHeader>
              <DialogTitle>How to turn off data training in {vendorName}</DialogTitle>
              <DialogDescription asChild>
                <div className="space-y-3 pt-1 text-left text-sm text-muted-foreground">
                  {training?.setting ? (
                    <p className="rounded-lg bg-muted/60 px-3 py-2 font-medium text-foreground" data-training-setting-path>
                      {training.setting}
                    </p>
                  ) : null}
                  {training?.steps && training.steps.length > 0 ? (
                    <ol className="list-decimal space-y-1.5 pl-5 text-foreground" data-training-steps>
                      {training.steps.map((step, index) => (
                        <li key={index}>{step}</li>
                      ))}
                    </ol>
                  ) : null}
                  {linkUrl ? (
                    <p className="text-xs">
                      <a
                        href={linkUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        data-training-setting-link
                        className="inline-flex items-center gap-1 font-medium text-foreground underline underline-offset-2 hover:text-primary"
                      >
                        Open {vendorName} setting
                        <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
                      </a>
                    </p>
                  ) : null}
                  <p className="text-xs text-muted-foreground" data-training-arc-cant-change>
                    Arc can&apos;t change this for you.
                  </p>
                </div>
              </DialogDescription>
            </DialogHeader>
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  );
}
