import { useRef, useState } from "react";
import { Camera, Loader2 } from "lucide-react";

import { AvatarCropDialog } from "@/components/AvatarCropDialog";
import { ContactFace } from "@/components/contacts/ContactFace";
import { contactsAvatarRemove, contactsAvatarSet } from "@/gateway/contactsApi";
import type { ContactAvatarSource } from "@/lib/remoteContacts";
import type { GatewayClient } from "@/gateway/client";
import type { ContactFaceSource } from "@/lib/contactFace";

export type ContactPicture = {
  avatarRef?: string | null;
  avatarSource?: ContactAvatarSource;
};

/**
 * The contact editor's picture: the contact's face (`ContactFace`, the one
 * rule), click to upload, and Remove for a picture the operator chose.
 *
 * The agent page's flow (`AvatarEditable` in `pages/AgentDetail.tsx`): any
 * `image/*` file, then the shared crop dialog, then one RPC with its data URL.
 * The runtime does the rest (`contacts.avatar.set`: size cap, sniff,
 * re-encode, the shared picture store), so nothing here trusts the file.
 *
 * A peer's picture is not the operator's to remove, only to replace: an upload
 * wins over it and removing the upload lets the peer's next picture back in.
 */
export function ContactAvatarEditor({
  contact,
  gateway,
  onChanged,
}: {
  contact: ContactFaceSource & ContactPicture;
  gateway: GatewayClient;
  onChanged: (picture: ContactPicture) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [cropFile, setCropFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const pick = (file: File) => {
    if (!file.type.startsWith("image/")) {
      setError("Choose an image file.");
      return;
    }
    setError(null);
    setCropFile(file);
  };

  const run = async (write: () => Promise<{ avatarRef?: string | null; avatarSource?: ContactAvatarSource }>) => {
    setBusy(true);
    setError(null);
    try {
      const next = await write();
      onChanged({ avatarRef: next.avatarRef ?? null, avatarSource: next.avatarSource });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const upload = (dataUrl: string) => {
    setCropFile(null);
    void run(() => contactsAvatarSet(gateway, contact.id, dataUrl));
  };

  const remove = () => {
    void run(() => contactsAvatarRemove(gateway, contact.id));
  };

  return (
    <div className="flex shrink-0 flex-col items-center gap-1" data-contact-avatar-editor={contact.id}>
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        className="hidden"
        data-testid="contact-avatar-input"
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) pick(file);
          event.target.value = "";
        }}
      />
      <button
        type="button"
        className="group relative rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => inputRef.current?.click()}
        disabled={busy}
        aria-label={`Upload a picture of ${contact.displayName}`}
      >
        <ContactFace contact={contact} className="h-16 w-16 rounded-full object-cover" />
        <span className="absolute inset-0 flex items-center justify-center rounded-full bg-black/40 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
          {busy ? (
            <Loader2 className="h-5 w-5 animate-spin text-white" aria-hidden="true" />
          ) : (
            <Camera className="h-5 w-5 text-white" aria-hidden="true" />
          )}
        </span>
      </button>
      {contact.avatarSource === "operator" && contact.avatarRef ? (
        <button
          type="button"
          className="text-[11px] text-muted-foreground hover:text-destructive disabled:opacity-50"
          onClick={remove}
          disabled={busy}
        >
          Remove picture
        </button>
      ) : null}
      {error ? <p className="max-w-[9rem] text-center text-[11px] text-destructive" role="alert">{error}</p> : null}
      <AvatarCropDialog file={cropFile} onConfirm={upload} onCancel={() => setCropFile(null)} />
    </div>
  );
}
