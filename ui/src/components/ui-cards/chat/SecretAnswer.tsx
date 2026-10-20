/**
 * A vault field's answer, read back: the lock and the word, never the value, its ticket or its vault reference. The
 * receipt in the chat (UiResponseCard.tsx) and the answered card's own field (components/VaultField.tsx) draw this one
 * marker, so the two read a secret alike; its rule is in styles/chat.css, which both load.
 */
import { Lock } from "lucide-react";
import { SECRET_ANSWER } from "./readBack";

export function SecretAnswer() {
  return (
    <span className="uc-secret">
      <Lock className="uc-secret-lock" size={12} strokeWidth={2} aria-hidden="true" />
      {SECRET_ANSWER}
    </span>
  );
}
