import { Copy, ExternalLink } from "lucide-react";
import { copyText } from "@/lib/copy-text";
import { cn } from "@/lib/utils";
import { COMMS_ICON_BUTTON_CLASS } from "./communications-classes";

/**
 * An address a person copies into another service (a webhook's, a phone
 * line's model and webhook URLs): its label, the address on one line cut with
 * an ellipsis and whole in its tooltip, a Copy button and, where opening it
 * means something, a link that opens it in a new tab. The address itself is
 * never hidden: it is what the person came for.
 */
export function CopyableAddress({
  label,
  address,
  copyWhat,
  openTitle,
  className,
}: {
  /** Shown before the address; left out where the row already says what it is. */
  label?: string;
  address: string;
  /** Names the address for the button and its confirmation: "Copy Model URL", "Model URL copied". */
  copyWhat: string;
  /** Offers to open the address in a new tab, with this as the link's tooltip. */
  openTitle?: string;
  className?: string;
}) {
  return (
    <div className={cn("flex min-w-0 items-center gap-1 text-xs", className)}>
      {label ? <span className="shrink-0 text-muted-foreground">{label}</span> : null}
      <code
        className="min-w-0 truncate rounded-md bg-[color-mix(in_srgb,hsl(var(--muted))_70%,hsl(var(--card)))] px-1.5 py-0.5 font-mono text-[11px] text-foreground"
        title={address}
        translate="no"
      >
        {address}
      </code>
      <button
        type="button"
        onClick={() => copyText(address, copyWhat)}
        className={COMMS_ICON_BUTTON_CLASS}
        title={`Copy ${copyWhat}`}
        aria-label={`Copy ${copyWhat}`}
      >
        <Copy className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
      {openTitle ? (
        <a
          href={address}
          target="_blank"
          rel="noreferrer"
          className={COMMS_ICON_BUTTON_CLASS}
          title={openTitle}
          aria-label={openTitle}
        >
          <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
        </a>
      ) : null}
    </div>
  );
}
