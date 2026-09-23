import { Copy } from "lucide-react";

import { copyText } from "@/lib/copy-text";

/**
 * A contact's handle (`c-7kq2`), small and copyable: the one id of theirs a
 * person is shown, and the one an agent is given, so it is what to copy to ask
 * an agent about them. Drawn the same on the People & agents tab and the
 * Contacts page. The click is the copy and nothing else, so a handle inside a
 * clickable card does not open the card.
 */
export function ContactHandle({ handle }: { handle: string }) {
  return (
    <button
      type="button"
      onClick={(event) => {
        event.stopPropagation();
        copyText(handle, "Handle");
      }}
      className="flex shrink-0 items-center gap-1 rounded px-1 font-mono text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
      title={`Copy ${handle}`}
      data-contact-handle={handle}
      translate="no"
    >
      {handle}
      <Copy className="h-3 w-3" aria-hidden="true" />
      <span className="sr-only">Copy handle</span>
    </button>
  );
}
