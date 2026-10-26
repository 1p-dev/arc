/**
 * The Sharing submenu of a file tab's More menu: one checkbox per share this
 * chat owns ("<share name>", on when this file is in it), Off (out of every
 * one), and New share…, which opens the Share dialog with this tab staged. A
 * share already holding another file of this filename offers its checkbox
 * disabled, with why (D4 as amended). Plain buttons, so it reads the same as a
 * side-opening submenu and as a phone's bottom sheet.
 */

import { Check, Plus } from "lucide-react";
import { shareNameKey } from "@/lib/sharing-vocabulary";
import { cn } from "@/lib/utils";
import { PeerText } from "./PeerText";
import { documentOfFile } from "./file-tab-match";
import type { ShareView } from "./share-types";

const ROW =
  "flex min-h-11 w-full items-center gap-2.5 rounded-[9px] px-2 py-1 text-left text-sm text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-60 md:min-h-8";

export function FileSharingMenu({
  shares,
  file,
  filename,
  busy,
  onToggle,
  onOff,
  onNewShare,
  closeMenu,
}: {
  /** The chat's live shares this instance owns. */
  shares: readonly ShareView[];
  file: { workspaceId: string; path: string };
  filename: string;
  busy: boolean;
  onToggle: (share: ShareView, on: boolean) => void;
  onOff: () => void;
  onNewShare: () => void;
  closeMenu: () => void;
}) {
  const key = shareNameKey(filename);
  const inAny = shares.some((share) => documentOfFile(share, file)?.state === "on");
  return (
    <div data-file-sharing-menu className="w-72 p-1.5">
      {shares.map((share) => {
        const doc = documentOfFile(share, file);
        const on = doc?.state === "on";
        const taken = !doc && share.documents.some((other) => other.state !== "dropped" && shareNameKey(other.filename) === key);
        return (
          <button
            key={share.shareId}
            type="button"
            role="menuitemcheckbox"
            aria-checked={on}
            disabled={busy || taken}
            className={ROW}
            onClick={() => {
              onToggle(share, !on);
              closeMenu();
            }}
          >
            <Check aria-hidden className={cn("h-4 w-4 shrink-0", on ? "opacity-100" : "opacity-0")} />
            <span className="min-w-0 flex-1">
              <PeerText value={share.name || "Untitled share"} />
              {taken ? (
                <span className="block text-[11px] text-muted-foreground">
                  A file named <PeerText value={filename} /> is already in <PeerText value={share.name || "this share"} />
                </span>
              ) : null}
            </span>
          </button>
        );
      })}
      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={!inAny}
        disabled={busy || !inAny}
        className={ROW}
        onClick={() => {
          onOff();
          closeMenu();
        }}
      >
        <Check aria-hidden className={cn("h-4 w-4 shrink-0", !inAny ? "opacity-100" : "opacity-0")} />
        Off
      </button>
      <button
        type="button"
        className={ROW}
        onClick={() => {
          onNewShare();
          closeMenu();
        }}
      >
        <Plus aria-hidden className="h-4 w-4 shrink-0" />
        New share…
      </button>
    </div>
  );
}
