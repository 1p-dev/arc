import { useId } from "react";
import { Eye, Send } from "lucide-react";

import { ShareCard } from "@/components/a2a/ShareCard";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { A2aShareCard as A2aShareCardData } from "@/lib/a2a-connections";

import { RowAction } from "./RowAction";
import { SHARING_FORM_CLASS, SHARING_HINT_CLASS, SHARING_INPUT_CLASS, SHARING_LABEL_CLASS } from "./sharing-page-classes";

/**
 * The paste box: a link somebody sent, the card behind it, and the ask.
 *
 * Drawing only. What a press does, and the rule that the RUNTIME fetches the
 * card rather than this browser, live in `RequestAccessSection`.
 *
 * The URL gets its own line. Three controls abreast collapsed it to about fifty
 * pixels once the assist panel was open, which is the ordinary case on this
 * page: a paste target you cannot read back.
 */
export function AskForAccessForm({
  url,
  label,
  preview,
  previewing,
  asking,
  onUrlChange,
  onLabelChange,
  onLook,
  onAsk,
}: {
  url: string;
  label: string;
  /** The card behind the pasted link, once the runtime has read it. */
  preview: A2aShareCardData | null;
  previewing: boolean;
  asking: boolean;
  onUrlChange: (next: string) => void;
  onLabelChange: (next: string) => void;
  onLook: () => void;
  onAsk: () => void;
}) {
  const urlId = useId();
  const labelId = useId();
  const empty = !url.trim();

  return (
    <div className={SHARING_FORM_CLASS} data-a2a-ask-form="true">
      <div className="space-y-1.5">
        <Label htmlFor={urlId} className={SHARING_LABEL_CLASS}>
          Link they sent you
        </Label>
        <Input
          id={urlId}
          value={url}
          onChange={(event) => onUrlChange(event.target.value)}
          onBlur={onLook}
          placeholder="Paste the link they sent you"
          autoComplete="off"
          spellCheck={false}
          disabled={asking}
          className={SHARING_INPUT_CLASS}
        />
      </div>

      {/* THE CARD, BEFORE THE ASK. Present as an empty live region before it
          has anything to say, so a screen reader announces the card when it
          arrives rather than mounting silently with it. */}
      <div role="status" aria-live="polite" className="!mt-0">
        {previewing ? (
          <p className={`${SHARING_HINT_CLASS} mt-4`}>Looking at that link…</p>
        ) : preview ? (
          <ShareCard
            card={preview}
            compact
            className="mt-4 rounded-lg border-0 bg-muted p-3"
            footnote="Asking sends them a request. Nothing happens until somebody there approves it with a code you send them."
          />
        ) : null}
      </div>

      {/* Its own line, like the link. Beside the buttons it was squeezed to a few
          characters whenever the assist panel was open, and its label wrapped. */}
      <div className="space-y-1.5 sm:max-w-md">
        <Label htmlFor={labelId} className={SHARING_LABEL_CLASS}>
          Your name for them <span className="font-normal text-muted-foreground">(optional)</span>
        </Label>
        <Input
          id={labelId}
          value={label}
          onChange={(event) => onLabelChange(event.target.value)}
          placeholder="So you recognise them later"
          disabled={asking}
          className={SHARING_INPUT_CLASS}
        />
      </div>

      <div className="grid grid-cols-2 gap-2 sm:flex sm:justify-end">
        {preview ? null : (
          <RowAction icon={Eye} busy={previewing} disabled={empty || previewing || asking} onClick={onLook}>
            Look at the link
          </RowAction>
        )}
        <RowAction
          primary
          icon={Send}
          className={preview ? "col-span-2 sm:col-span-1" : undefined}
          busy={asking}
          disabled={empty || asking}
          onClick={onAsk}
        >
          Ask for access
        </RowAction>
      </div>
    </div>
  );
}
