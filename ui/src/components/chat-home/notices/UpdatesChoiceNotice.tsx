import { useState } from "react";
import { Info, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { UpdatesChoiceDialog } from "@/components/updates/UpdatesChoiceDialog";
import { useUpdatesStatus } from "@/gateway/updatesApi";

/**
 * Quiet notice on the new-chat home screen asking a self-hosted owner how Arc
 * should check for new versions and notices from 1p.
 *
 * - Renders nothing on hosted installations or older runtimes without `updates.status`.
 * - Model updates run automatically by default unless env-locked; new versions
 *   and notices wait until the owner chooses.
 * - Clicking `×` calls `updates.dismissChoicePrompt` (7-day snooze returning once)
 *   and never turns checks off for good.
 * - A refused or disconnected `×` leaves the notice visible and explains why.
 */
export function UpdatesChoiceNotice() {
  const { supported, status, setPolicy, dismissChoicePrompt } = useUpdatesStatus();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const [dismissError, setDismissError] = useState<string | null>(null);

  const showBanner = Boolean(supported && status && !status.isHosted && status.needsChoice && status.showChoiceNotice);
  if (!showBanner && !(dialogOpen && status && !status.isHosted)) {
    return null;
  }
  const hideLabel = status && status.choicePromptDismissedCount >= 1 ? "Hide from Home" : "Hide for a week";

  const handleDismiss = async () => {
    if (dismissing) return;
    setDismissing(true);
    setDismissError(null);
    const result = await dismissChoicePrompt();
    setDismissing(false);
    if (!result.ok) {
      setDismissError(result.message);
    }
  };

  return (
    <>
      {showBanner ? (
        <Notice
          tone="info"
          compact
          role="status"
          data-updates-choice-notice=""
          className="items-center text-left [&>svg:first-child]:mt-0"
        >
          <Info aria-hidden="true" />
          <NoticeText>
            Choose how Arc checks for new versions and notices from 1p.
          </NoticeText>
          <NoticeEnd className="flex items-center gap-1">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 px-3 text-xs"
              onClick={() => {
                setDismissError(null);
                setDialogOpen(true);
              }}
            >
              Choose settings
            </Button>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              disabled={dismissing}
              className="h-7 w-7 text-muted-foreground hover:text-foreground [&_svg]:size-3.5"
              aria-label={hideLabel}
              title={hideLabel}
              onClick={() => void handleDismiss()}
            >
              <X aria-hidden="true" />
            </Button>
          </NoticeEnd>
          {dismissError ? <NoticeText role="alert">{dismissError}</NoticeText> : null}
        </Notice>
      ) : null}
      {status ? (
        <UpdatesChoiceDialog
          open={dialogOpen}
          onOpenChange={setDialogOpen}
          status={status}
          onSave={setPolicy}
        />
      ) : null}
    </>
  );
}
