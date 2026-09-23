import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { contactFace, type ContactFaceSource } from "@/lib/contactFace";

/**
 * A contact's face as an image, by the one rule (`lib/contactFace.ts`). Sized
 * and rounded by the caller; decorative, because the name is always beside it.
 */
export function ContactFace({ contact, className }: { contact: ContactFaceSource; className: string }) {
  const face = contactFace(contact);
  return (
    <img
      src={getAgentAvatarUrl(face)}
      alt=""
      onError={handleAvatarError(face)}
      className={className}
      draggable={false}
      data-contact-face={contact.id}
    />
  );
}
